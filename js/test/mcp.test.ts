import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import { z } from "zod";

import { cassette, CassetteMismatchError } from "../src/index.js";
import { offlineTransport } from "../src/mcp.js";

let dir: string;
let calls: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cassettekit-mcp-"));
  calls = [];
  delete process.env.CASSETTEKIT_RECORD_MODE;
});

function makeServer(): McpServer {
  const server = new McpServer({ name: "orders", version: "1.0.0" });
  server.registerTool(
    "issue_refund",
    { description: "Refund an order", inputSchema: { order_id: z.string() } },
    async ({ order_id }) => {
      calls.push(order_id);
      return { content: [{ type: "text", text: `refunded ${order_id} (#${calls.length})` }] };
    },
  );
  return server;
}

async function connectInMemory(): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await makeServer().connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

async function use(orderId = "123") {
  const client = await connectInMemory();
  const tools = await client.listTools();
  const result = await client.callTool({ name: "issue_refund", arguments: { order_id: orderId } });
  await client.close();
  return [tools.tools.map((t) => t.name), (result.content as { text: string }[])[0]!.text];
}

test("an in-process server is replayed", async () => {
  const path = join(dir, "mcp.yaml");
  const rec = cassette(path);
  const live = await rec.run(() => use());
  const play = cassette(path);
  const again = await play.run(() => use());
  expect(live).toEqual([["issue_refund"], "refunded 123 (#1)"]);
  expect(again).toEqual(live);
  expect(calls).toEqual(["123"]);
  expect(rec.recorded).toBe(3); // initialize + tools/list + tools/call
  expect(play.recorded).toBe(0);
  const text = readFileSync(path, "utf8");
  expect(text).toContain("kind: mcp");
  expect(text).toContain("method: tools/call");
  expect(text).toContain("server: orders");
});

test("changed arguments are a mismatch with a diff", async () => {
  const path = join(dir, "mcp.yaml");
  await cassette(path).run(() => use("123"));
  const error = await cassette(path).run(() => use("456")).catch((e) => e);
  expect(error).toBeInstanceOf(CassetteMismatchError);
  expect(error.message).toContain("mcp orders tools/call");
  expect(error.message).toMatch(/-\s+"order_id": "123"/);
  expect(error.message).toMatch(/\+\s+"order_id": "456"/);
});

test("MCP errors are recorded and thrown again", async () => {
  const path = join(dir, "err.yaml");
  const run = () =>
    cassette(path).run(async () => {
      const client = await connectInMemory();
      const error = await client.readResource({ uri: "file:///missing" }).catch((e) => e);
      await client.close();
      return error;
    });
  const live = await run();
  const replayed = await run();
  expect(live).toBeInstanceOf(McpError);
  expect(replayed).toBeInstanceOf(McpError);
  expect([replayed.code, replayed.message]).toEqual([live.code, live.message]);
});

const SERVER_SCRIPT = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const server = new McpServer({ name: "weather", version: "1.0.0" });
server.registerTool("forecast", { inputSchema: { city: z.string() } }, async ({ city }) => ({
  content: [{ type: "text", text: "sunny in " + city }],
}));
await server.connect(new StdioServerTransport());
`;

test("offlineTransport: replay never starts the stdio server", async () => {
  // The script lives next to node_modules so its imports resolve.
  const script = join(process.cwd(), "test", ".weather-server.tmp.mjs");
  writeFileSync(script, SERVER_SCRIPT);
  const path = join(dir, "stdio.yaml");
  const run = (command: string, args: string[], recordMode?: "none") =>
    cassette(path, { recordMode }).run(async () => {
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(offlineTransport(new StdioClientTransport({ command, args })));
      const result = await client.callTool({ name: "forecast", arguments: { city: "Oslo" } });
      await client.close();
      return (result.content as { text: string }[])[0]!.text;
    });

  const live = await run(process.execPath, [script]);
  const replayed = await run("cassettekit-no-such-server", [], "none");
  expect(live).toBe("sunny in Oslo");
  expect(replayed).toBe(live);
});
