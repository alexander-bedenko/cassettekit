from __future__ import annotations

import asyncio
import sys
import textwrap

import pytest

pytest.importorskip("mcp")

from mcp import Client, StdioServerParameters, stdio_client  # noqa: E402
from mcp.server.mcpserver import MCPServer  # noqa: E402
from mcp.shared.exceptions import MCPError  # noqa: E402

import llmcassette  # noqa: E402
from llmcassette import CassetteMismatchError, cassette  # noqa: E402

calls: list = []


def make_server() -> MCPServer:
    server = MCPServer("orders")

    @server.tool()
    def issue_refund(order_id: str) -> str:
        """Refund an order."""
        calls.append(order_id)
        return f"refunded {order_id} (#{len(calls)})"

    return server


@pytest.fixture(autouse=True)
def _reset():
    calls.clear()


async def use(server, order_id: str = "123"):
    async with Client(server) as client:
        tools = await client.list_tools()
        result = await client.call_tool("issue_refund", {"order_id": order_id})
        return [t.name for t in tools.tools], result.content[0].text


def test_in_process_server_is_replayed(tmp_path):
    path = tmp_path / "mcp.yaml"
    server = make_server()

    async def run():
        async with cassette(path) as cas:
            return await use(server), cas

    (live, rec) = asyncio.run(run())
    (again, play) = asyncio.run(run())
    assert live == again == (["issue_refund"], "refunded 123 (#1)")
    assert calls == ["123"], "the tool must not run on replay"
    assert rec.recorded >= 3 and play.recorded == 0  # handshake + list + call

    text = path.read_text(encoding="utf-8")
    assert "kind: mcp" in text and "method: tools/call" in text and "server: orders" in text


def test_changed_arguments_are_a_mismatch(tmp_path):
    path = tmp_path / "mcp.yaml"
    server = make_server()

    async def run(order_id):
        async with cassette(path):
            return await use(server, order_id)

    asyncio.run(run("123"))
    with pytest.raises(CassetteMismatchError) as info:
        asyncio.run(run("456"))
    message = str(info.value)
    assert "mcp orders tools/call" in message
    assert '-    "order_id": "123"' in message and '+    "order_id": "456"' in message


def test_mcp_errors_are_replayed(tmp_path):
    path = tmp_path / "err.yaml"
    server = make_server()

    async def run():
        async with cassette(path):
            async with Client(server) as client:
                with pytest.raises(MCPError) as info:
                    await client.read_resource("file:///missing")
                return info.value.code, info.value.message

    assert asyncio.run(run()) == asyncio.run(run())
    assert "error:" in path.read_text(encoding="utf-8")


SERVER_SCRIPT = """
from mcp.server.mcpserver import MCPServer

server = MCPServer("weather")

@server.tool()
def forecast(city: str) -> str:
    return f"sunny in {city}"

server.run()
"""


def test_stdio_server_is_not_started_on_replay(tmp_path):
    script = tmp_path / "weather_server.py"
    script.write_text(textwrap.dedent(SERVER_SCRIPT), encoding="utf-8")
    path = tmp_path / "stdio.yaml"

    async def run(params, mode=None):
        async with cassette(path, record_mode=mode):
            async with Client(llmcassette.mcp.transport(stdio_client(params))) as client:
                result = await client.call_tool("forecast", {"city": "Oslo"})
                return result.content[0].text

    live = asyncio.run(run(StdioServerParameters(command=sys.executable, args=[str(script)])))
    # A command that does not exist: replay must not try to start it.
    missing = StdioServerParameters(command="llmcassette-no-such-server")
    replayed = asyncio.run(run(missing, mode="none"))
    assert live == replayed == "sunny in Oslo"


def test_transport_is_live_without_cassette(tmp_path):
    script = tmp_path / "weather_server.py"
    script.write_text(textwrap.dedent(SERVER_SCRIPT), encoding="utf-8")

    async def run():
        params = StdioServerParameters(command=sys.executable, args=[str(script)])
        async with Client(llmcassette.mcp.transport(stdio_client(params))) as client:
            return (await client.call_tool("forecast", {"city": "Rome"})).content[0].text

    assert asyncio.run(run()) == "sunny in Rome"
