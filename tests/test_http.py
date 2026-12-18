from __future__ import annotations

import asyncio
import re
import time

import anthropic
import openai
import pytest

from llmcassette import CassetteMismatchError, cassette
from conftest import SECRET_KEY

MODEL = "claude-test"


def ask(client, text: str, **extra) -> str:
    msg = client.messages.create(model=MODEL, max_tokens=50, messages=[{"role": "user", "content": text}], **extra)
    return msg.content[0].text


@pytest.fixture
def claude(llm_server):
    return anthropic.Anthropic(api_key=SECRET_KEY, base_url=llm_server.url, max_retries=0)


def test_records_then_replays_offline(tmp_path, llm_server, claude):
    path = tmp_path / "hello.yaml"
    with cassette(path) as cas:
        first = ask(claude, "hello")
    assert llm_server.hits == 1 and cas.recorded == 1
    assert path.exists()

    with cassette(path) as cas:
        again = ask(claude, "hello")
    assert again == first == "answer #1"
    assert llm_server.hits == 1, "replay must not touch the network"
    assert cas.played == 1 and cas.recorded == 0


def test_secrets_are_not_written(tmp_path, llm_server, claude):
    path = tmp_path / "secrets.yaml"
    with cassette(path):
        ask(claude, "hello")
    text = path.read_text(encoding="utf-8")
    assert SECRET_KEY not in text
    assert "secret-cookie" not in text
    assert "x-stainless" not in text  # machine-specific noise
    assert "request-id: req_fake" in text  # useful headers stay


def test_gzip_body_is_stored_readable(tmp_path, llm_server, claude):
    path = tmp_path / "gzip.yaml"
    with cassette(path):
        ask(claude, "hello")
    text = path.read_text(encoding="utf-8")
    assert "answer #1" in text and "content-encoding" not in text


def test_async_client(tmp_path, llm_server):
    path = tmp_path / "async.yaml"

    async def run() -> str:
        client = anthropic.AsyncAnthropic(api_key=SECRET_KEY, base_url=llm_server.url, max_retries=0)
        msg = await client.messages.create(model=MODEL, max_tokens=5, messages=[{"role": "user", "content": "hi"}])
        return msg.content[0].text

    @cassette(path)
    async def recorded() -> str:
        return await run()

    assert asyncio.run(recorded()) == "answer #1"
    assert asyncio.run(recorded()) == "answer #1"
    assert llm_server.hits == 1


def test_streaming_replays_same_events(tmp_path, llm_server, claude):
    path = tmp_path / "stream.yaml"

    def stream() -> list:
        with claude.messages.stream(model=MODEL, max_tokens=5, messages=[{"role": "user", "content": "s"}]) as s:
            return list(s.text_stream)

    with cassette(path):
        live = stream()
    with cassette(path):
        replayed = stream()
    assert live == replayed == ["streamed ", "#1"]
    assert llm_server.hits == 1
    assert "event: message_start" in path.read_text(encoding="utf-8")


def test_openai_sdk(tmp_path, llm_server):
    client = openai.OpenAI(api_key=SECRET_KEY, base_url=llm_server.url + "/v1", max_retries=0)

    def chat() -> str:
        r = client.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "hi"}])
        return r.choices[0].message.content

    path = tmp_path / "openai.yaml"
    with cassette(path):
        live = chat()
    with cassette(path):
        assert chat() == live == "openai answer #1"
    assert llm_server.hits == 1


def test_changed_prompt_fails_fast_with_diff(tmp_path, llm_server):
    # Default retries on: the error must not be wrapped and retried by the SDK.
    client = anthropic.Anthropic(api_key=SECRET_KEY, base_url=llm_server.url)
    path = tmp_path / "prompt.yaml"
    with cassette(path):
        ask(client, "Refund order 123")

    started = time.monotonic()
    with pytest.raises(CassetteMismatchError) as info:
        with cassette(path):
            ask(client, "Refund order 456")
    assert time.monotonic() - started < 1, "no SDK retry backoff"
    message = str(info.value)
    assert re.search(r'^\s*-\s+"content": "Refund order 123",$', message, re.M)
    assert re.search(r'^\s*\+\s+"content": "Refund order 456",$', message, re.M)
    assert "--record-mode=update" in message
    assert llm_server.hits == 1


def test_mismatch_still_fails_if_agent_swallows_it(tmp_path, llm_server, claude):
    path = tmp_path / "swallow.yaml"
    with cassette(path):
        ask(claude, "a")
    with pytest.raises(CassetteMismatchError):
        with cassette(path):
            try:
                ask(claude, "b")
            except BaseException:
                pass  # a careless agent loop


def test_none_mode_without_file(tmp_path, llm_server, claude):
    with pytest.raises(CassetteMismatchError, match="does not exist"):
        with cassette(tmp_path / "missing.yaml", record_mode="none"):
            ask(claude, "hello")
    assert llm_server.hits == 0


def test_ci_defaults_to_replay_only(tmp_path, llm_server, claude, monkeypatch):
    monkeypatch.setenv("CI", "true")
    with pytest.raises(CassetteMismatchError, match="'none'"):
        with cassette(tmp_path / "ci.yaml"):
            ask(claude, "hello")
    assert llm_server.hits == 0


def test_env_override_wins_over_code(tmp_path, llm_server, claude, monkeypatch):
    path = tmp_path / "env.yaml"
    with cassette(path):
        ask(claude, "hello")
    monkeypatch.setenv("LLMCASSETTE_RECORD_MODE", "all")
    with cassette(path, record_mode="none"):
        assert ask(claude, "hello") == "answer #2"


def test_update_mode_rerecords_and_prunes(tmp_path, llm_server, claude):
    path = tmp_path / "update.yaml"
    with cassette(path):
        ask(claude, "keep me")
        ask(claude, "old prompt")

    with cassette(path, record_mode="update") as cas:
        assert ask(claude, "keep me") == "answer #1"  # replayed
        assert ask(claude, "new prompt") == "answer #3"  # recorded
    assert (cas.played, cas.recorded) == (1, 1)
    text = path.read_text(encoding="utf-8")
    assert "new prompt" in text and "keep me" in text and "old prompt" not in text


def test_new_episodes_keeps_old(tmp_path, llm_server, claude):
    path = tmp_path / "episodes.yaml"
    with cassette(path):
        ask(claude, "one")
    with cassette(path, record_mode="new_episodes"):
        ask(claude, "two")
    text = path.read_text(encoding="utf-8")
    assert "one" in text and "two" in text


def test_identical_requests_replay_in_order(tmp_path, llm_server, claude):
    path = tmp_path / "order.yaml"
    with cassette(path):
        live = [ask(claude, "same"), ask(claude, "same")]
    with cassette(path):
        replayed = [ask(claude, "same"), ask(claude, "same"), ask(claude, "same")]
    assert live == ["answer #1", "answer #2"]
    assert replayed == ["answer #1", "answer #2", "answer #2"]  # last one repeats


def test_ignore_body_fields(tmp_path, llm_server, claude):
    path = tmp_path / "ignore.yaml"
    opts = {"ignore_body_fields": ["metadata.user_id"]}
    with cassette(path, **opts):
        ask(claude, "hello", metadata={"user_id": "run-1"})
    with cassette(path, **opts):
        assert ask(claude, "hello", metadata={"user_id": "run-2"}) == "answer #1"
    assert llm_server.hits == 1


def test_no_cassette_means_no_interception(llm_server, claude):
    ask(claude, "x")
    ask(claude, "x")
    assert llm_server.hits == 2


def test_plain_httpx_and_httpx2_clients(tmp_path, llm_server):
    import httpx
    import httpx2

    def body(text):
        return {"model": "m", "max_tokens": 1, "messages": [{"role": "user", "content": text}]}

    path = tmp_path / "raw.yaml"
    for _ in range(2):
        with cassette(path):
            a = httpx.post(llm_server.url + "/v1/messages", json=body("one")).json()
            b = httpx2.post(llm_server.url + "/v1/messages", json=body("two")).json()
    assert [a["content"][0]["text"], b["content"][0]["text"]] == ["answer #1", "answer #2"]
    assert llm_server.hits == 2  # second loop fully replayed
