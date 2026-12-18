from __future__ import annotations

INNER = """
import pytest
import cassettekit

calls = []

@cassettekit.tool
def search(q):
    calls.append(q)
    return {{"hits": [q.upper()]}}

@pytest.mark.cassette
def test_marker():
    assert search("{query}") == {{"hits": ["{upper}"]}}

def test_fixture(cassette):
    search("fixture")
    assert cassette.path.name == "test_fixture.yaml"

@pytest.mark.cassette("custom/explicit.yaml")
def test_explicit_path(cassette):
    search("explicit")
    assert cassette.path.as_posix().endswith("custom/explicit.yaml")

@pytest.mark.parametrize("x", ["a b", "c"])
@pytest.mark.cassette
def test_param(x):
    search(x)

def test_calls_were_replayed_or_recorded():
    pass
"""


def write(pytester, query="hello"):
    pytester.makepyfile(test_agent=INNER.format(query=query, upper=query.upper()))


def test_records_then_replays(pytester):
    write(pytester)
    first = pytester.runpytest()
    first.assert_outcomes(passed=6)
    first.stdout.fnmatch_lines(["*cassettekit: 5 cassette(s) written*"])

    root = pytester.path
    assert (root / "cassettes" / "test_agent" / "test_marker.yaml").exists()
    assert (root / "cassettes" / "test_agent" / "test_param_a_b.yaml").exists()
    assert (root / "custom" / "explicit.yaml").exists()

    second = pytester.runpytest("--record-mode=none")
    second.assert_outcomes(passed=6)
    assert "cassette(s) written" not in second.stdout.str()


def test_changed_call_fails_in_replay_mode(pytester):
    write(pytester)
    pytester.runpytest().assert_outcomes(passed=6)

    write(pytester, query="changed")
    result = pytester.runpytest("--record-mode=none")
    result.assert_outcomes(passed=5, failed=1)
    result.stdout.fnmatch_lines(["*CassetteMismatchError: cassettekit: no recording matches this tool call*"])
    assert "error" not in result.parseoutcomes()  # no second error at teardown


def test_update_mode_fixes_it(pytester):
    write(pytester)
    pytester.runpytest().assert_outcomes(passed=6)
    write(pytester, query="changed")
    pytester.runpytest("--record-mode=update").assert_outcomes(passed=6)
    text = (pytester.path / "cassettes" / "test_agent" / "test_marker.yaml").read_text(encoding="utf-8")
    assert "changed" in text and "hello" not in text
    pytester.runpytest("--record-mode=none").assert_outcomes(passed=6)


def test_swallowed_mismatch_fails_at_teardown(pytester):
    pytester.makepyfile(test_swallow="""
import pytest, cassettekit

@cassettekit.tool
def t(x):
    return x

@pytest.mark.cassette(record_mode="none")
def test_it():
    try:
        t(1)
    except BaseException:
        pass
""")
    result = pytester.runpytest()
    result.assert_outcomes(passed=1, errors=1)
    result.stdout.fnmatch_lines(["*CassetteMismatchError*"])
