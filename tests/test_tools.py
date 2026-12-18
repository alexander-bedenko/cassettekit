from __future__ import annotations

import asyncio
import dataclasses

import anthropic
import pytest

import cassettekit
from cassettekit import CassetteMismatchError, RecordedToolError, cassette
from conftest import SECRET_KEY

side_effects: list = []


@cassettekit.tool
def issue_refund(order_id: str, amount: float = 10.0) -> dict:
    side_effects.append(order_id)
    return {"status": "refunded", "order_id": order_id, "amount": amount, "n": len(side_effects)}


@pytest.fixture(autouse=True)
def _reset():
    side_effects.clear()


def test_tool_replay_skips_the_real_function(tmp_path):
    path = tmp_path / "tool.yaml"
    with cassette(path):
        live = issue_refund("123")
    with cassette(path):
        # Positional vs keyword and defaults do not change the match.
        replayed = issue_refund(order_id="123", amount=10.0)
    assert replayed == live
    assert side_effects == ["123"]


def test_tool_with_new_args_is_a_mismatch(tmp_path):
    path = tmp_path / "tool.yaml"
    with cassette(path):
        issue_refund("123")
    with pytest.raises(CassetteMismatchError, match="tool issue_refund"):
        with cassette(path):
            issue_refund("999")


def test_tool_errors_are_replayed(tmp_path):
    @cassettekit.tool(name="lookup")
    def lookup(key: str) -> str:
        side_effects.append(key)
        raise KeyError(key)

    path = tmp_path / "err.yaml"
    for _ in range(2):
        with cassette(path):
            with pytest.raises(KeyError):
                lookup("nope")
    assert side_effects == ["nope"]


def test_unrebuildable_error_becomes_recorded_tool_error(tmp_path):
    class Weird(Exception):
        def __init__(self, a, b):
            super().__init__(f"{a}/{b}")

    @cassettekit.tool
    def boom() -> None:
        raise Weird(1, 2)

    path = tmp_path / "weird.yaml"
    with cassette(path):
        with pytest.raises(Weird):
            boom()
    with cassette(path):
        with pytest.raises(RecordedToolError, match="1/2"):
            boom()


def test_async_tool_and_custom_serialization(tmp_path):
    @dataclasses.dataclass
    class Order:
        id: str
        total: float

    @cassettekit.tool(dump=dataclasses.asdict, load=lambda d: Order(**d))
    async def fetch_order(order_id: str) -> Order:
        side_effects.append(order_id)
        return Order(order_id, 42.0)

    async def run():
        async with cassette(tmp_path / "async_tool.yaml"):
            return await fetch_order("7")

    assert asyncio.run(run()) == Order("7", 42.0)
    assert asyncio.run(run()) == Order("7", 42.0)
    assert side_effects == ["7"]


def test_method_tool_ignores_self(tmp_path):
    class Db:
        @cassettekit.tool
        def get(self, key: str) -> str:
            side_effects.append(key)
            return key.upper()

    path = tmp_path / "method.yaml"
    with cassette(path):
        Db().get("a")
    with cassette(path):
        assert Db().get("a") == "A"  # a different instance still matches
    assert side_effects == ["a"]


def run_refund_agent(client, request: str) -> dict:
    """A minimal agent loop: model -> tool -> model."""
    tools = [{"name": "issue_refund", "description": "Refund an order",
              "input_schema": {"type": "object", "properties": {"order_id": {"type": "string"}}}}]
    messages = [{"role": "user", "content": request}]
    calls = []
    while True:
        msg = client.messages.create(model="claude-test", max_tokens=100, tools=tools, messages=messages)
        if msg.stop_reason != "tool_use":
            return {"answer": msg.content[0].text, "tool_calls": calls}
        messages.append({"role": "assistant", "content": [b.model_dump() for b in msg.content]})
        results = []
        for block in msg.content:
            if block.type == "tool_use":
                calls.append(block.name)
                out = issue_refund(**block.input)
                results.append({"type": "tool_result", "tool_use_id": block.id, "content": str(out)})
        messages.append({"role": "user", "content": results})


def test_full_agent_loop_is_replayed(tmp_path, llm_server):
    client = anthropic.Anthropic(api_key=SECRET_KEY, base_url=llm_server.url, max_retries=0)
    path = tmp_path / "refund_flow.yaml"

    with cassette(path):
        live = run_refund_agent(client, "Please refund order 123")
    with cassette(path) as cas:
        replayed = run_refund_agent(client, "Please refund order 123")

    assert replayed == live
    assert replayed["tool_calls"] == ["issue_refund"]
    assert llm_server.hits == 2  # only the recording run
    assert side_effects == ["123"]  # the refund really happened once
    assert (cas.played, cas.recorded) == (3, 0)  # 2 LLM calls + 1 tool call
