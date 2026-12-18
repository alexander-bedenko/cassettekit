/**
 * Intercepts `globalThis.fetch`, which the Anthropic, OpenAI and most other
 * TypeScript LLM SDKs (and LangChain.js on top of them) use. Streaming (SSE)
 * responses are stored whole and replayed byte for byte.
 *
 * SDK clients keep a reference to `fetch` from when they were created, so
 * the patch goes in once, when cassettekit is first imported, and passes
 * calls straight through while no cassette is in use.
 */

import { currentCassette, type Cassette, type HttpInteraction } from "./cassette.js";
import type { Body } from "./matching.js";

/** Never written to a cassette. */
export const SECRET_HEADERS = new Set([
  "authorization", "proxy-authorization", "x-api-key", "api-key", "x-goog-api-key",
  "cookie", "set-cookie", "openai-organization", "openai-project", "anthropic-organization-id",
]);
/** Request headers that only add noise to cassette diffs (machine, SDK version, ...). */
const NOISY_REQUEST = [/^user-agent$/, /^accept-encoding$/, /^connection$/, /^host$/, /^content-length$/, /^x-stainless-/];
/** Response headers that would be wrong once the body is stored decoded. */
const NOISY_RESPONSE = [/^content-encoding$/, /^content-length$/, /^transfer-encoding$/, /^connection$/, /^keep-alive$/, /^date$/];

const PATCHED = Symbol.for("cassettekit.fetch");
type PatchedFetch = typeof fetch & { [PATCHED]?: typeof fetch };

function filtered(headers: Headers, noisy: RegExp[], cas: Cassette): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    const lname = name.toLowerCase();
    if (SECRET_HEADERS.has(lname) || cas.extraFilteredHeaders.has(lname)) return;
    if (noisy.some((re) => re.test(lname))) return;
    out[lname] = value;
  });
  return out;
}

export function encodeBody(bytes: Uint8Array, contentType: string): Body {
  if (bytes.length === 0) return null;
  if (contentType.toLowerCase().includes("json")) {
    try {
      return { json: JSON.parse(new TextDecoder().decode(bytes)) };
    } catch {
      // not JSON after all; fall through
    }
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { base64: Buffer.from(bytes).toString("base64") };
  }
}

export function decodeBody(body: Body | undefined): Uint8Array<ArrayBuffer> {
  if (!body) return new Uint8Array();
  if ("json" in body) return new TextEncoder().encode(JSON.stringify(body.json));
  if ("text" in body) return new TextEncoder().encode(body.text);
  return new Uint8Array(Buffer.from(body.base64, "base64"));
}

function buildResponse(data: HttpInteraction["response"]): Response {
  const empty = [101, 204, 205, 304].includes(data.status);
  const bytes = decodeBody(data.body);
  return new Response(empty ? null : bytes, { status: data.status, headers: data.headers ?? {} });
}

/**
 * The SDKs retry any error thrown by fetch, with backoff, and wrap it in a
 * connection error. A non-retryable 400 carrying the message reaches the
 * test at once instead; the cassette also rethrows the error when it stops.
 */
function mismatchResponse(message: string): Response {
  const body = { type: "error", error: { type: "cassette_mismatch", message } };
  return new Response(JSON.stringify(body), {
    status: 400,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  });
}

export function installFetch(): void {
  const current = globalThis.fetch as PatchedFetch | undefined;
  if (!current || current[PATCHED]) return;
  const original = current;

  const patched: PatchedFetch = async function cassettekitFetch(input: RequestInfo | URL, init?: RequestInit) {
    const cas = currentCassette();
    if (!cas) return original(input, init);

    const request = new Request(input, init);
    const bytes = new Uint8Array(await request.clone().arrayBuffer());
    const stored: HttpInteraction["request"] = {
      method: request.method,
      url: request.url,
      headers: filtered(request.headers, NOISY_REQUEST, cas),
      body: encodeBody(bytes, request.headers.get("content-type") ?? ""),
    };

    const hit = cas.lookup({ kind: "http", request: stored });
    if (hit?.kind === "http") return buildResponse(hit.response);
    if (!cas.canRecord) return mismatchResponse(cas.mismatch({ kind: "http", request: stored }).message);

    const live = await original(request);
    const liveBytes = new Uint8Array(await live.arrayBuffer());
    const response: HttpInteraction["response"] = {
      status: live.status,
      headers: filtered(live.headers, NOISY_RESPONSE, cas),
      body: encodeBody(liveBytes, live.headers.get("content-type") ?? ""),
    };
    cas.record({ kind: "http", request: stored, response });
    return buildResponse(response);
  } as PatchedFetch;
  patched[PATCHED] = original;
  globalThis.fetch = patched;
}

export function uninstallFetch(): void {
  const current = globalThis.fetch as PatchedFetch;
  if (current?.[PATCHED]) globalThis.fetch = current[PATCHED]!;
}
