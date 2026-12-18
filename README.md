# llmcassette

[![CI](https://github.com/alexander-bedenko/llmcassette/actions/workflows/ci.yml/badge.svg)](https://github.com/alexander-bedenko/llmcassette/actions/workflows/ci.yml)
[![PyPI](https://img.shields.io/pypi/v/llmcassette)](https://pypi.org/project/llmcassette/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Record and replay LLM and tool calls, so agent tests run **offline, instantly,
for free and the same way every time**.

```python
import pytest

@pytest.mark.cassette
def test_refund_agent():
    result = agent.run("Refund order 123")
    assert result.tool_calls[0].name == "issue_refund"
```

The first run calls the real APIs and saves every request and response to
`tests/cassettes/test_refund/test_refund_agent.yaml`. Every later run replays
that file: no network, no tokens, no API key, no flakiness. Commit the
cassette; in CI the tests pass for forks too.

## Install

```bash
pip install llmcassette
```

The pytest plugin loads by itself.

## What it records

* **Any LLM SDK built on httpx or httpx2**: Anthropic, OpenAI, Mistral, Groq,
  LangChain on top of them, and so on. Sync, async and streaming (SSE) responses.
* **MCP servers**, through the official `mcp` SDK (v2): every request a
  `ClientSession` or `mcp.Client` sends, over any transport.
* **Your own tools**, with `@llmcassette.tool`: database lookups, payments,
  anything with side effects. On replay the function is not run at all.

```python
import llmcassette

@llmcassette.tool
def issue_refund(order_id: str, amount: float = 10.0) -> dict:
    return payments.refund(order_id, amount)   # runs only while recording
```

Arguments are matched by name, defaults applied, `self` ignored. Exceptions
are recorded and re-raised. Results must be JSON-like, or give `dump`/`load`:

```python
import dataclasses

@llmcassette.tool(dump=dataclasses.asdict, load=lambda d: Order(**d))
async def fetch_order(order_id: str) -> Order: ...
```

## MCP

Nothing to configure: any MCP client used inside a cassette is recorded,
including the handshake, `tools/list`, `tools/call`, resources and prompts.
Wrap the transport with `llmcassette.mcp.transport` and replay runs won't
even start the server, so CI needs neither its binary nor its credentials:

```python
import llmcassette
from mcp import Client, StdioServerParameters, stdio_client

params = StdioServerParameters(command="uvx", args=["my-mcp-server"])

@pytest.mark.anyio          # or pytest-asyncio
@pytest.mark.cassette
async def test_agent_uses_mcp():
    async with Client(llmcassette.mcp.transport(stdio_client(params))) as client:
        result = await client.call_tool("forecast", {"city": "Oslo"})
```

Calls are matched on server name, method and params (`_meta` is ignored, so
upgrading the SDK keeps cassettes valid). MCP errors are recorded and
re-raised as `MCPError`. Install with `pip install "llmcassette[mcp]"`.

## Three ways to use it

```python
@pytest.mark.cassette                                   # default path
@pytest.mark.cassette("cassettes/refund.yaml", ignore_body_fields=["metadata.user_id"])
def test_a(): ...

def test_b(cassette):                                   # fixture
    agent.run("...")
    assert cassette.played == 3

with llmcassette.cassette("refund.yaml"):             # anywhere, also `async with`
    agent.run("...")
```

## Record modes

| mode | replays | records | use it for |
|---|---|---|---|
| `once` (default) | yes | only if the file is missing | everyday local runs |
| `none` (default when `CI` is set) | yes | never | CI |
| `update` | yes | what doesn't match; **drops stale recordings** | after changing a prompt or tool |
| `new_episodes` | yes | what doesn't match; keeps everything | adding calls |
| `all` | no | everything, overwrites | refreshing against a new model |

Pick one with `pytest --record-mode=update` or `LLMCASSETTE_RECORD_MODE=update`
(these win over the value in code).

## When the prompt changes

A request with no recording fails at once, with a diff against the closest
recording, instead of silently calling the API:

```
llmcassette: no recording matches this http call in tests/cassettes/refund.yaml

Closest recording differs:
  @@ -6,3 +6,3 @@
       {
  -        "content": "Refund order 123",
  +        "content": "Refund order 456",
           "role": "user"

It was not recorded because record mode is 'once' and the cassette already exists.
If the change is intended, re-record with  pytest --record-mode=update
```

The error derives from `BaseException`, like `pytest.fail`, so SDKs don't wrap
it in a connection error and retry it, and an agent's `except Exception`
doesn't swallow it. If something swallows it anyway, the test still fails.

## Safe to commit

API keys, auth headers and cookies are never written. Machine-specific
headers (`user-agent`, `x-stainless-*`) are left out to keep diffs clean.
Bodies are stored as readable YAML, so a cassette diff in a pull request
shows exactly how the agent's behaviour changed. Add your own with
`filter_headers=[...]`.

## Matching options

* `match_on=("method", "url", "body")`: also `"path"` (ignores the host).
* `ignore_body_fields=["metadata.user_id"]`: dotted paths, applied through lists.
* `ignore_query_params=[...]`.
* `allow_repeats=True`: identical requests replay in recorded order, then the
  last one repeats.

## Roadmap

* Adapters for the Anthropic and OpenAI Agents SDKs, and MCP SDK v1.
* `vitest` / `jest` package for TypeScript agents (same cassette format).
* `llmcassette diff`: compare an agent's behaviour between two cassettes or
  two model versions.
