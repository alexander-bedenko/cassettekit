"""pytest integration, loaded automatically once llmcassette is installed.

    @pytest.mark.cassette                    # tests/cassettes/<module>/<test>.yaml
    def test_agent(): ...

    @pytest.mark.cassette("custom/path.yaml", ignore_body_fields=["metadata"])
    def test_other(): ...

    def test_with_fixture(cassette):          # same default path
        ...
        assert cassette.played == 2
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Iterator, Optional

import pytest

from . import _core as _cassette
from . import modes
from ._core import Cassette
from .modes import RecordMode


def pytest_addoption(parser: pytest.Parser) -> None:
    group = parser.getgroup("llmcassette", "record and replay LLM and tool calls")
    group.addoption(
        "--record-mode",
        dest="llmcassette_record_mode",
        default=None,
        choices=[m.value for m in RecordMode],
        help="once (default), none (default when CI is set), new_episodes, update or all.",
    )
    parser.addini("llmcassette_dir", "Cassette folder next to each test module.", default="cassettes")


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line(
        "markers",
        "cassette(path=None, **options): record/replay LLM and tool calls for this test.",
    )
    modes.set_override(config.getoption("llmcassette_record_mode"))
    _cassette.written_paths.clear()


def pytest_unconfigure(config: pytest.Config) -> None:
    modes.set_override(None)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo):
    outcome = yield
    report = outcome.get_result()
    if report.when == "call" and report.failed:
        item._llmcassette_call_failed = True  # type: ignore[attr-defined]


def pytest_terminal_summary(terminalreporter, exitstatus, config) -> None:
    paths = sorted({str(p) for p in _cassette.written_paths})
    if paths:
        terminalreporter.write_sep("-", f"llmcassette: {len(paths)} cassette(s) written")
        for p in paths:
            terminalreporter.write_line(f"  {p}")


def default_path(node: pytest.Item, folder: str) -> Path:
    module = Path(str(node.fspath))
    test_id = node.nodeid.split("::", 1)[1] if "::" in node.nodeid else node.name
    name = re.sub(r"[^\w.\-]+", "_", test_id.replace("::", ".")).strip("_")
    return module.parent / folder / module.stem / f"{name}.yaml"


def _build(request: pytest.FixtureRequest, marker: Optional[pytest.Mark]) -> Cassette:
    args = marker.args if marker else ()
    options = dict(marker.kwargs) if marker else {}
    path = args[0] if args else options.pop("path", None)
    if path is None:
        path = default_path(request.node, request.config.getini("llmcassette_dir"))
    else:
        path = Path(path)
        if not path.is_absolute():
            path = Path(str(request.config.rootpath)) / path
    return Cassette(path, **options)


def _run(request: pytest.FixtureRequest, cas: Cassette) -> Iterator[Cassette]:
    cas._start()
    request.node._llmcassette = cas
    try:
        yield cas
    finally:
        failed = getattr(request.node, "_llmcassette_call_failed", False)
        cas._stop(raise_errors=not failed)


@pytest.fixture(autouse=True)
def _llmcassette_marker(request: pytest.FixtureRequest) -> Iterator[None]:
    marker = request.node.get_closest_marker("cassette")
    if marker is None:
        yield
        return
    yield from (None for _ in _run(request, _build(request, marker)))


@pytest.fixture
def cassette(request: pytest.FixtureRequest) -> Iterator[Cassette]:
    """The test's cassette (from @pytest.mark.cassette, or a default one)."""
    existing = getattr(request.node, "_llmcassette", None)
    if existing is not None:
        yield existing
        return
    yield from _run(request, _build(request, None))
