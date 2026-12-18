/**
 * MCP support for the official TypeScript SDK (`@modelcontextprotocol/sdk`).
 *
 * Importing this module (or `cassettekit/setup`) makes every request an MCP
 * `Client` sends inside a cassette record and replay: `initialize`,
 * `tools/list`, `tools/call`, resources, prompts. Results are stored after
 * the SDK validated them and are validated again on replay.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

import { currentCassette, type McpInteraction } from "./cassette.js";
import { toJsonable } from "./matching.js";

const PATCHED = Symbol.for("cassettekit.mcp");

type RequestFn = (request: { method: string; params?: unknown }, schema: unknown, options?: unknown) => Promise<unknown>;
type Parser = { parse?: (value: unknown) => unknown };

function parseWith(schema: unknown, value: unknown): unknown {
  const parser = schema as Parser;
  return typeof parser?.parse === "function" ? parser.parse(value) : value;
}

function serverName(client: Client): string {
  return client.getServerVersion()?.name ?? "";
}

export function installMcp(): void {
  const proto = Client.prototype as unknown as { request: RequestFn; [PATCHED]?: RequestFn };
  if (proto[PATCHED]) return;
  const original = proto.request;

  proto.request = async function (this: Client, request, schema, options) {
    const cas = currentCassette();
    if (!cas) return original.call(this, request, schema, options);

    const call = {
      kind: "mcp" as const,
      server: serverName(this),
      method: request.method,
      params: toJsonable(request.params ?? {}),
    };
    const hit = cas.lookup(call);
    if (hit?.kind === "mcp") {
      if (hit.error) throw new McpError(hit.error.code, hit.error.message, hit.error.data);
      return parseWith(schema, structuredClone(hit.result));
    }
    if (!cas.canRecord) throw cas.mismatch(call);

    try {
      const result = await original.call(this, request, schema, options);
      cas.record({ ...call, result: toJsonable(result) });
      return result;
    } catch (error) {
      if (error instanceof McpError) {
        const entry: McpInteraction = {
          ...call,
          error: { code: error.code, message: error.message.replace(/^MCP error -?\d+: /, "") },
        };
        if (error.data !== undefined) entry.error!.data = toJsonable(error.data);
        cas.record(entry);
      }
      throw error;
    }
  };
  proto[PATCHED] = original;
}

/**
 * Wrap a real transport so replay runs never start the server:
 *
 *     await client.connect(offlineTransport(new StdioClientTransport({ command: "my-server" })));
 *
 * While recording (or with no cassette) it is the real transport. When the
 * active cassette can only replay, nothing is spawned or called: every
 * request is answered from the cassette and notifications are dropped.
 */
export function offlineTransport(real: Transport): Transport {
  let offline = false;
  const handlers: Pick<Transport, "onclose" | "onerror" | "onmessage"> = {};
  const wrapper: Transport = {
    async start() {
      const cas = currentCassette();
      offline = !!cas && !cas.canRecord;
      if (!offline) return real.start();
    },
    async send(message, options) {
      if (!offline) return real.send(message, options);
    },
    async close() {
      if (!offline) return real.close();
      handlers.onclose?.();
    },
    get sessionId() {
      return offline ? undefined : real.sessionId;
    },
    setProtocolVersion(version: string) {
      if (!offline) real.setProtocolVersion?.(version);
    },
  };
  for (const name of ["onclose", "onerror", "onmessage"] as const) {
    Object.defineProperty(wrapper, name, {
      get: () => handlers[name],
      set: (fn) => {
        handlers[name] = fn;
        (real as unknown as Record<string, unknown>)[name] = fn;
      },
      enumerable: true,
    });
  }
  return wrapper;
}

installMcp();
