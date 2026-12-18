import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { cassette, CassetteMismatchError } from "../src/index.js";
import { SECRET_KEY, startFakeServer, type FakeServer } from "./fake-server.js";

let server: FakeServer;
let dir: string;
const MODEL = "claude-test";

beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(() => server.close());
beforeEach(() => {
  server.hits = 0;
  dir = mkdtempSync(join(tmpdir(), "cassettekit-"));
  delete process.env.CI;
  delete process.env.CASSETTEKIT_RECORD_MODE;
});

const claude = (maxRetries = 0) => new Anthropic({ apiKey: SECRET_KEY, baseURL: server.url, maxRetries });

async function ask(client: Anthropic, text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const msg = await client.messages.create({ model: MODEL, max_tokens: 50, messages: [{ role: "user", content: text }], ...extra });
  return (msg.content[0] as { text: string }).text;
}

const file = (name: string) => join(dir, name);
const read = (name: string) => readFileSync(file(name), "utf8");

describe("anthropic sdk", () => {
  test("records then replays offline", async () => {
    const client = claude();
    const rec = cassette(file("hello.yaml"));
    const first = await rec.run(() => ask(client, "hello"));
    expect([server.hits, rec.recorded]).toEqual([1, 1]);
    expect(existsSync(file("hello.yaml"))).toBe(true);

    const play = cassette(file("hello.yaml"));
    const again = await play.run(() => ask(claude(), "hello"));
    expect(again).toBe(first);
    expect(first).toBe("answer #1");
    expect(server.hits).toBe(1);
    expect([play.played, play.recorded]).toEqual([1, 0]);
  });

  test("secrets and noise are not written; useful headers stay", async () => {
    await cassette(file("s.yaml")).run(() => ask(claude(), "hello"));
    const text = read("s.yaml");
    expect(text).not.toContain(SECRET_KEY);
    expect(text).not.toContain("secret-cookie");
    expect(text).not.toContain("x-stainless");
    expect(text).not.toContain("content-encoding");
    expect(text).toContain("request-id: req_fake");
    expect(text).toContain("answer #1"); // gzip body stored decoded
  });

  test("a client created before the cassette is still recorded", async () => {
    const early = claude();
    await cassette(file("early.yaml")).run(() => ask(early, "hi"));
    await cassette(file("early.yaml")).run(() => ask(early, "hi"));
    expect(server.hits).toBe(1);
  });

  test("streaming replays the same events", async () => {
    const stream = async () => {
      const texts: string[] = [];
      const s = claude().messages.stream({ model: MODEL, max_tokens: 5, messages: [{ role: "user", content: "s" }] });
      s.on("text", (t) => texts.push(t));
      await s.finalMessage();
      return texts;
    };
    const live = await cassette(file("stream.yaml")).run(stream);
    const replayed = await cassette(file("stream.yaml")).run(stream);
    expect(live).toEqual(["streamed ", "#1"]);
    expect(replayed).toEqual(live);
    expect(server.hits).toBe(1);
    expect(read("stream.yaml")).toContain("event: message_start");
  });

  test("a changed prompt fails fast with a diff, without SDK retries", async () => {
    const client = claude(2); // retries on
    await cassette(file("p.yaml")).run(() => ask(client, "Refund order 123"));

    const play = cassette(file("p.yaml"));
    const started = Date.now();
    const failure = await play.run(() => ask(client, "Refund order 456")).catch((e) => e);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(failure.message).toContain("no recording matches this http call");
    expect(failure.message).toMatch(/^\s*-\s+"content": "Refund order 123"/m);
    expect(failure.message).toMatch(/^\s*\+\s+"content": "Refund order 456"/m);
    expect(failure.message).toContain("CASSETTEKIT_RECORD_MODE=update");
    expect(play.errors[0]).toBeInstanceOf(CassetteMismatchError);
    expect(server.hits).toBe(1);
  });

  test("a swallowed mismatch still fails when the cassette stops", async () => {
    await cassette(file("sw.yaml")).run(() => ask(claude(), "a"));
    const run = cassette(file("sw.yaml")).run(async () => {
      await ask(claude(), "b").catch(() => undefined); // a careless agent loop
    });
    await expect(run).rejects.toBeInstanceOf(CassetteMismatchError);
  });

  test("CI defaults to replay only", async () => {
    process.env.CI = "true";
    const run = cassette(file("ci.yaml")).run(() => ask(claude(), "hello"));
    await expect(run).rejects.toThrow(/'none'.*does not exist/);
    expect(server.hits).toBe(0);
  });

  test("the env var wins over the code", async () => {
    await cassette(file("env.yaml")).run(() => ask(claude(), "hello"));
    process.env.CASSETTEKIT_RECORD_MODE = "all";
    const again = await cassette(file("env.yaml"), { recordMode: "none" }).run(() => ask(claude(), "hello"));
    expect(again).toBe("answer #2");
  });

  test("update mode re-records and prunes stale recordings", async () => {
    await cassette(file("u.yaml")).run(async () => {
      await ask(claude(), "keep me");
      await ask(claude(), "old prompt");
    });
    const upd = cassette(file("u.yaml"), { recordMode: "update" });
    await upd.run(async () => {
      expect(await ask(claude(), "keep me")).toBe("answer #1");
      expect(await ask(claude(), "new prompt")).toBe("answer #3");
    });
    expect([upd.played, upd.recorded]).toEqual([1, 1]);
    const text = read("u.yaml");
    expect(text).toContain("new prompt");
    expect(text).toContain("keep me");
    expect(text).not.toContain("old prompt");
  });

  test("identical requests replay in order, then the last repeats", async () => {
    const live = await cassette(file("o.yaml")).run(async () => [await ask(claude(), "same"), await ask(claude(), "same")]);
    const replayed = await cassette(file("o.yaml")).run(async () => [
      await ask(claude(), "same"),
      await ask(claude(), "same"),
      await ask(claude(), "same"),
    ]);
    expect(live).toEqual(["answer #1", "answer #2"]);
    expect(replayed).toEqual(["answer #1", "answer #2", "answer #2"]);
  });

  test("ignoreBodyFields", async () => {
    const opts = { ignoreBodyFields: ["metadata.user_id"] };
    await cassette(file("i.yaml"), opts).run(() => ask(claude(), "hello", { metadata: { user_id: "run-1" } }));
    const again = await cassette(file("i.yaml"), opts).run(() => ask(claude(), "hello", { metadata: { user_id: "run-2" } }));
    expect(again).toBe("answer #1");
    expect(server.hits).toBe(1);
  });

  test("concurrent cassettes stay apart with run()", async () => {
    const [a, b] = await Promise.all([
      cassette(file("a.yaml")).run(() => ask(claude(), "a")),
      cassette(file("b.yaml")).run(() => ask(claude(), "b")),
    ]);
    expect(read("a.yaml")).toContain("content: a");
    expect(read("b.yaml")).toContain("content: b");
    expect(read("a.yaml")).not.toContain("content: b");
    expect([a, b].sort()).toEqual(["answer #1", "answer #2"]);
  });

  test("no cassette means no interception", async () => {
    await ask(claude(), "x");
    await ask(claude(), "x");
    expect(server.hits).toBe(2);
  });
});

test("openai sdk", async () => {
  const client = new OpenAI({ apiKey: SECRET_KEY, baseURL: `${server.url}/v1`, maxRetries: 0 });
  const chat = async () => {
    const r = await client.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "hi" }] });
    return r.choices[0]!.message.content;
  };
  const live = await cassette(file("openai.yaml")).run(chat);
  const replayed = await cassette(file("openai.yaml")).run(chat);
  expect(live).toBe("openai answer #1");
  expect(replayed).toBe(live);
  expect(server.hits).toBe(1);
});

test("plain fetch", async () => {
  const body = JSON.stringify({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "raw" }] });
  const call = () =>
    fetch(`${server.url}/v1/messages`, { method: "POST", body, headers: { "content-type": "application/json" } }).then((r) => r.json());
  const live = await cassette(file("raw.yaml")).run(call);
  const replayed = await cassette(file("raw.yaml")).run(call);
  expect(replayed).toEqual(live);
  expect(server.hits).toBe(1);
});
