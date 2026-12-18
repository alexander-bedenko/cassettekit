import Anthropic from "@anthropic-ai/sdk";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";

import { cassette, CassetteMismatchError, RecordedToolError, tool } from "../src/index.js";
import { SECRET_KEY, startFakeServer, type FakeServer } from "./fake-server.js";

let dir: string;
let sideEffects: string[] = [];
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(() => server.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cassettekit-tools-"));
  sideEffects = [];
  server.hits = 0;
});

const issueRefund = tool("issue_refund", async (orderId: string, amount = 10) => {
  sideEffects.push(orderId);
  return { status: "refunded", orderId, amount, n: sideEffects.length };
});

test("replay skips the real function", async () => {
  const path = join(dir, "t.yaml");
  const live = await cassette(path).run(() => issueRefund("123"));
  const replayed = await cassette(path).run(() => issueRefund("123"));
  expect(replayed).toEqual(live);
  expect(sideEffects).toEqual(["123"]);
});

test("new arguments are a mismatch", async () => {
  const path = join(dir, "t.yaml");
  await cassette(path).run(() => issueRefund("123"));
  await expect(cassette(path).run(() => issueRefund("999"))).rejects.toThrow(/tool issue_refund/);
});

test("sync tools stay sync on replay", async () => {
  const add = tool("add", (a: number, b: number) => {
    sideEffects.push("add");
    return a + b;
  });
  const path = join(dir, "sync.yaml");
  await cassette(path).run(() => expect(add(1, 2)).toBe(3));
  await cassette(path).run(() => expect(add(1, 2)).toBe(3)); // a number, not a Promise
  expect(sideEffects).toEqual(["add"]);
});

test("errors are recorded and thrown again", async () => {
  class NotFound extends Error {
    override name = "NotFound";
  }
  const lookup = tool("lookup", async (key: string) => {
    sideEffects.push(key);
    throw new NotFound(`no ${key}`);
  });
  const path = join(dir, "err.yaml");
  await expect(cassette(path).run(() => lookup("x"))).rejects.toBeInstanceOf(NotFound);
  const replayed = await cassette(path).run(() => lookup("x")).catch((e) => e);
  expect(replayed).toBeInstanceOf(RecordedToolError);
  expect([replayed.name, replayed.message]).toEqual(["NotFound", "no x"]);
  expect(sideEffects).toEqual(["x"]);
});

test("dump and load keep custom types", async () => {
  class Order {
    constructor(readonly id: string, readonly total: number) {}
  }
  const fetchOrder = tool("fetch_order", async (id: string) => new Order(id, 42), {
    dump: (o) => ({ id: o.id, total: o.total }),
    load: (d) => new Order((d as Order).id, (d as Order).total),
  });
  const path = join(dir, "dump.yaml");
  await cassette(path).run(() => fetchOrder("7"));
  const order = await cassette(path).run(() => fetchOrder("7"));
  expect(order).toBeInstanceOf(Order);
  expect(order.total).toBe(42);
});

async function runRefundAgent(client: Anthropic, request: string) {
  const tools = [{ name: "issue_refund", description: "Refund an order", input_schema: { type: "object" as const, properties: { order_id: { type: "string" } } } }];
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: request }];
  const calls: string[] = [];
  for (;;) {
    const msg = await client.messages.create({ model: "claude-test", max_tokens: 100, tools, messages });
    if (msg.stop_reason !== "tool_use") return { answer: (msg.content[0] as { text: string }).text, toolCalls: calls };
    messages.push({ role: "assistant", content: msg.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of msg.content) {
      if (block.type !== "tool_use") continue;
      calls.push(block.name);
      const out = await issueRefund((block.input as { order_id: string }).order_id);
      results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(out) });
    }
    messages.push({ role: "user", content: results });
  }
}

test("a whole agent loop is replayed", async () => {
  const client = new Anthropic({ apiKey: SECRET_KEY, baseURL: server.url, maxRetries: 0 });
  const path = join(dir, "refund_flow.yaml");
  const live = await cassette(path).run(() => runRefundAgent(client, "Please refund order 123"));
  const play = cassette(path);
  const replayed = await play.run(() => runRefundAgent(client, "Please refund order 123"));
  expect(replayed).toEqual(live);
  expect(replayed.toolCalls).toEqual(["issue_refund"]);
  expect(server.hits).toBe(2);
  expect(sideEffects).toEqual(["123"]);
  expect([play.played, play.recorded]).toEqual([3, 0]);
});

test("CassetteMismatchError is exported", () => {
  expect(new CassetteMismatchError("x")).toBeInstanceOf(Error);
});
