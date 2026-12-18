# cassettekit for TypeScript

[![CI](https://github.com/alexander-bedenko/cassettekit/actions/workflows/ci.yml/badge.svg)](https://github.com/alexander-bedenko/cassettekit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/cassettekit)](https://www.npmjs.com/package/cassettekit)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Record and replay LLM, MCP and tool calls, so agent tests run **offline,
instantly, for free and the same way every time**. A vitest companion to the
[Python package](https://github.com/alexander-bedenko/cassettekit), with the
same cassette format.

```ts
import { test } from "cassettekit/vitest";

test("refunds the order", async ({ expect }) => {
  const result = await agent.run("Refund order 123");
  expect(result.toolCalls[0].name).toBe("issue_refund");
});
```

The first run calls the real APIs and saves every request and response to
`__cassettes__/agent.test.ts/refunds_the_order.yaml` next to the test file.
Every later run replays that file: no network, no tokens, no API key, no
flakiness. Commit the cassettes; in CI the tests pass for forks too.

## Install

```bash
npm install -D cassettekit
```

```ts
// vitest.config.ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { setupFiles: ["cassettekit/setup"] },
});
```

The setup file matters: SDK clients keep the `fetch` they saw when they were
created, so cassettekit must patch it before your code builds a client.

## What it records

* **Any SDK built on `fetch`**: Anthropic, OpenAI, LangChain.js on top of
  them, the Vercel AI SDK, plain `fetch`. Streaming (SSE) included.
* **MCP servers**, through `@modelcontextprotocol/sdk`: every request a
  `Client` sends (handshake, `tools/list`, `tools/call`, resources, prompts).
* **Your own tools**, with `tool()`. On replay the function does not run.

```ts
import { tool } from "cassettekit";

export const issueRefund = tool("issue_refund", async (orderId: string) => {
  return payments.refund(orderId); // runs only while recording
});
```

Arguments are matched by value. Errors are recorded and thrown again as
`RecordedToolError` with the original `name` and `message`. Results must be
JSON-like, or pass `{ dump, load }`. Sync tools stay sync on replay.

## MCP

With `cassettekit/setup` in place there is nothing to configure. Wrap the
transport with `offlineTransport` and replay runs won't even start the
server, so CI needs neither its binary nor its credentials:

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { offlineTransport } from "cassettekit/mcp";

const client = new Client({ name: "my-agent", version: "1.0.0" });
await client.connect(offlineTransport(new StdioClientTransport({ command: "my-mcp-server" })));
```

Calls are matched on server name, method and params; `_meta` is ignored.

## Ways to use it

```ts
import { test, withCassette } from "cassettekit/vitest";
import { cassette } from "cassettekit";

// 1. Every test gets a cassette; `cassette` is in the test context.
test("a", async ({ cassette }) => {
  await agent.run("...");
  expect(cassette.played).toBe(3);
});

// 2. Options or an explicit path for one test (works with vitest's own `test` too).
test("b", withCassette({ ignoreBodyFields: ["metadata.user_id"] }, async () => { ... }));
test("c", withCassette("fixtures/c.yaml", async () => { ... }));

// 3. Anywhere, any test runner. `run()` keeps concurrent cassettes apart.
await cassette("fixtures/d.yaml").run(() => agent.run("..."));
```

Defaults for all cassettes go in the setup file: `configureCassettes({ ... })`.

## Record modes

| mode | replays | records | use it for |
|---|---|---|---|
| `once` (default) | yes | only if the file is missing | everyday local runs |
| `none` (default when `CI` is set) | yes | never | CI |
| `update` | yes | what doesn't match; **drops stale recordings** | after changing a prompt or tool |
| `new_episodes` | yes | what doesn't match; keeps everything | adding calls |
| `all` | no | everything, overwrites | refreshing against a new model |

```bash
CASSETTEKIT_RECORD_MODE=update npx vitest run
```

The environment variable wins over `recordMode` in code.

## When the prompt changes

A request with no recording fails at once with a diff against the closest
recording, instead of silently calling the API:

```
cassettekit: no recording matches this http call in __cassettes__/agent.test.ts/refunds.yaml

Closest recording differs (- recorded, + now):
    "messages": [
      {
  -     "content": "Refund order 123",
  +     "content": "Refund order 456",

It was not recorded because record mode is 'once' and the cassette already exists.
If the change is intended, re-record with CASSETTEKIT_RECORD_MODE=update and review the cassette diff.
```

SDKs retry anything `fetch` throws, so a mismatch is answered with a
non-retryable `400` that carries this message; the SDK raises it at once.
The test also fails if the agent swallows the error.

## Safe to commit

API keys, auth headers and cookies are never written; machine-specific
headers (`user-agent`, `x-stainless-*`) are left out to keep diffs clean.
Bodies are stored as readable YAML, so a cassette diff in a pull request
shows exactly how the agent's behaviour changed. Add your own with
`filterHeaders`.

## Options

`cassette(path, options)`, `withCassette(options, fn)` and
`configureCassettes(options)` take:

* `recordMode`: see above.
* `matchOn`: default `["method", "url", "body"]`; `"path"` ignores the host.
* `ignoreBodyFields`: dotted paths, applied through arrays.
* `ignoreQueryParams`, `filterHeaders`.
* `allowRepeats` (default `true`): identical requests replay in recorded
  order, then the last one repeats.

## License

MIT
