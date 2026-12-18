/**
 * A fake LLM server speaking just enough of the Anthropic and OpenAI APIs.
 * Every answer carries a hit counter, so a replayed answer is easy to tell
 * from a fresh one, and tests can count how many real calls they made.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

export const SECRET_KEY = "sk-test-SECRET-do-not-record";

export interface FakeServer {
  url: string;
  hits: number;
  close(): Promise<void>;
}

type Json = Record<string, any>;

function anthropicMessage(body: Json, n: number): Json {
  const last = body.messages[body.messages.length - 1];
  const content = last.content;
  let blocks: Json[];
  let stop = "end_turn";
  if (Array.isArray(content) && content.some((b: Json) => b.type === "tool_result")) {
    blocks = [{ type: "text", text: `Refund done (call #${n})` }];
  } else if (body.tools && JSON.stringify(content).toLowerCase().includes("refund")) {
    blocks = [{ type: "tool_use", id: `toolu_${n}`, name: "issue_refund", input: { order_id: "123" } }];
    stop = "tool_use";
  } else {
    blocks = [{ type: "text", text: `answer #${n}` }];
  }
  return {
    id: `msg_${n}`, type: "message", role: "assistant", model: body.model, content: blocks,
    stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
  };
}

function anthropicStream(body: Json, n: number): string {
  const events: [string, Json][] = [
    ["message_start", { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "streamed " } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `#${n}` } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  return events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
}

function openaiCompletion(body: Json, n: number): Json {
  return {
    id: `chatcmpl-${n}`, object: "chat.completion", created: 1700000000, model: body.model,
    choices: [{ index: 0, message: { role: "assistant", content: `openai answer #${n}` }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
  };
}

function send(req: IncomingMessage, res: ServerResponse, payload: string, contentType: string, gzipOk: boolean) {
  let bytes: Buffer = Buffer.from(payload);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "request-id": "req_fake",
    "set-cookie": "session=secret-cookie",
  };
  if (gzipOk && String(req.headers["accept-encoding"] ?? "").includes("gzip")) {
    bytes = gzipSync(bytes);
    headers["content-encoding"] = "gzip";
  }
  headers["content-length"] = String(bytes.length);
  res.writeHead(200, headers);
  res.end(bytes);
}

export async function startFakeServer(): Promise<FakeServer> {
  const state = { hits: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const n = ++state.hits;
      const path = (req.url ?? "").split("?")[0];
      if (path === "/v1/messages" && body.stream) send(req, res, anthropicStream(body, n), "text/event-stream", false);
      else if (path === "/v1/messages") send(req, res, JSON.stringify(anthropicMessage(body, n)), "application/json", true);
      else if (path === "/v1/chat/completions") send(req, res, JSON.stringify(openaiCompletion(body, n)), "application/json", true);
      else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get hits() {
      return state.hits;
    },
    set hits(value: number) {
      state.hits = value;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
