/**
 * How a live request is matched against recorded ones. Requests are stored
 * as plain objects, the same shape the Python package writes:
 *
 *     { method, url, headers, body: { json } | { text } | { base64 } | null }
 */

export type Body = { json: unknown } | { text: string } | { base64: string } | null;

export interface StoredRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Body;
}

export type MatchField = "method" | "url" | "path" | "body";
export const DEFAULT_MATCH_ON: readonly MatchField[] = ["method", "url", "body"];

/** JSON with object keys sorted at every level: equal data gives equal text. */
export function canonicalJson(value: unknown, indent?: number): string {
  return JSON.stringify(sortKeys(value), null, indent) ?? "null";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object" && (value as object).constructor === Object) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** A JSON-safe deep copy (drops undefined, turns Dates into strings, ...). */
export function toJsonable(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v)));
}

function dropPath(value: unknown, parts: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) dropPath(item, parts);
    return;
  }
  if (!value || typeof value !== "object" || parts.length === 0) return;
  const [head, ...rest] = parts;
  const obj = value as Record<string, unknown>;
  if (rest.length === 0) delete obj[head!];
  else if (head! in obj) dropPath(obj[head!], rest);
}

export interface MatcherOptions {
  matchOn?: readonly MatchField[];
  /** Dotted paths dropped from JSON bodies before matching, e.g. `metadata.user_id`. */
  ignoreBodyFields?: readonly string[];
  ignoreQueryParams?: readonly string[];
}

export class RequestMatcher {
  readonly matchOn: readonly MatchField[];
  private readonly ignoreBodyFields: string[][];
  private readonly ignoreQueryParams: Set<string>;

  constructor(options: MatcherOptions = {}) {
    this.matchOn = options.matchOn ?? DEFAULT_MATCH_ON;
    this.ignoreBodyFields = (options.ignoreBodyFields ?? []).map((f) => f.split("."));
    this.ignoreQueryParams = new Set(options.ignoreQueryParams ?? []);
  }

  private normalizeUrl(raw: string, withHost: boolean): string {
    const url = new URL(raw);
    const params = [...url.searchParams.entries()]
      .filter(([k]) => !this.ignoreQueryParams.has(k))
      .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
    const query = new URLSearchParams(params).toString();
    const tail = url.pathname + (query ? `?${query}` : "");
    return withHost ? `${url.protocol}//${url.host.toLowerCase()}${tail}` : tail;
  }

  /** The part of a stored body that matching looks at. */
  bodyView(body: Body | undefined): unknown {
    if (!body) return null;
    if ("json" in body) {
      const data = structuredClone(body.json);
      for (const path of this.ignoreBodyFields) dropPath(data, path);
      return data;
    }
    return "text" in body ? body.text : body.base64;
  }

  key(request: StoredRequest): string[] {
    return this.matchOn.map((field) => {
      switch (field) {
        case "method":
          return request.method.toUpperCase();
        case "url":
          return this.normalizeUrl(request.url, true);
        case "path":
          return this.normalizeUrl(request.url, false);
        case "body":
          return canonicalJson(this.bodyView(request.body));
      }
    });
  }

  describe(request: StoredRequest): string {
    const head = `${request.method.toUpperCase()} ${this.normalizeUrl(request.url, true)}`;
    const body = this.bodyView(request.body);
    if (body === null || body === undefined) return head;
    return `${head}\n${typeof body === "string" ? body : canonicalJson(body, 2)}`;
  }
}
