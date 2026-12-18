import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse, stringify } from "yaml";

import { lineDiff, similarity } from "./diff.js";
import { canonicalJson, type MatcherOptions, RequestMatcher, type StoredRequest } from "./matching.js";
import { ENV_VAR, parseMode, type RecordMode, resolveMode } from "./modes.js";

export const FORMAT_VERSION = 1;

export interface HttpInteraction {
  kind: "http";
  request: StoredRequest;
  response: { status: number; headers?: Record<string, string>; body?: StoredRequest["body"] };
}
export interface ToolInteraction {
  kind: "tool";
  name: string;
  args: unknown;
  async?: boolean;
  result?: unknown;
  error?: { type: string; message: string };
}
export interface McpInteraction {
  kind: "mcp";
  server: string;
  method: string;
  params: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
export type Interaction = HttpInteraction | ToolInteraction | McpInteraction;
/** A call before its outcome is known. */
export type Call =
  | Pick<HttpInteraction, "kind" | "request">
  | Omit<ToolInteraction, "result" | "error">
  | Omit<McpInteraction, "result" | "error">;

export interface CassetteOptions extends MatcherOptions {
  recordMode?: RecordMode;
  /** Extra header names never written to the cassette (case-insensitive). */
  filterHeaders?: readonly string[];
  /** When every matching recording was used, repeat the last one (replay-only modes). */
  allowRepeats?: boolean;
}

/** Thrown (and remembered) when a call has no recording and may not be recorded. */
export class CassetteMismatchError extends Error {
  override name = "CassetteMismatchError";
}

let defaults: CassetteOptions = {};

/** Options every cassette starts from, e.g. in a vitest setup file. */
export function configureCassettes(options: CassetteOptions): void {
  defaults = { ...options };
}

const storage = new AsyncLocalStorage<Cassette>();
const stack: Cassette[] = [];

/** Paths written during this process. */
export const writtenPaths: string[] = [];

/** The cassette in use: the one `run()` scoped, else the innermost started one. */
export function currentCassette(): Cassette | undefined {
  return storage.getStore() ?? stack[stack.length - 1];
}

export class Cassette {
  readonly path: string;
  readonly matcher: RequestMatcher;
  readonly extraFilteredHeaders: Set<string>;
  readonly allowRepeats: boolean;
  private readonly modeOption?: RecordMode;

  mode: RecordMode = "once";
  interactions: Interaction[] = [];
  errors: CassetteMismatchError[] = [];
  played = 0;
  recorded = 0;
  private keys: string[] = [];
  private used: boolean[] = [];
  private fileExisted = false;
  private dirty = false;
  private active = false;

  constructor(path: string, options: CassetteOptions = {}) {
    const merged = { ...defaults, ...options };
    this.path = resolve(path);
    if (merged.recordMode) parseMode(merged.recordMode);
    this.modeOption = merged.recordMode;
    this.matcher = new RequestMatcher(merged);
    this.extraFilteredHeaders = new Set((merged.filterHeaders ?? []).map((h) => h.toLowerCase()));
    this.allowRepeats = merged.allowRepeats ?? true;
  }

  get canRecord(): boolean {
    if (this.mode === "none") return false;
    if (this.mode === "once") return !this.fileExisted;
    return true;
  }

  get canReplay(): boolean {
    return this.mode !== "all";
  }

  keyOf(interaction: Call | Interaction): string {
    switch (interaction.kind) {
      case "http":
        return canonicalJson(["http", ...this.matcher.key(interaction.request)]);
      case "tool":
        return canonicalJson(["tool", interaction.name, interaction.args ?? []]);
      case "mcp":
        return canonicalJson(["mcp", interaction.server ?? "", interaction.method, keyParams(interaction.params)]);
    }
  }

  private describe(interaction: Call | Interaction): string {
    switch (interaction.kind) {
      case "http":
        return this.matcher.describe(interaction.request);
      case "tool":
        return `tool ${interaction.name}\n${canonicalJson(interaction.args ?? [], 2)}`;
      case "mcp":
        return `mcp ${interaction.server || "?"} ${interaction.method}\n${canonicalJson(keyParams(interaction.params), 2)}`;
    }
  }

  // ------------------------------------------------------------ lifecycle

  start(): this {
    if (this.active) throw new Error(`cassettekit: ${this.path} is already in use`);
    this.mode = resolveMode(this.modeOption);
    this.interactions = [];
    this.keys = [];
    this.used = [];
    this.errors = [];
    this.played = 0;
    this.recorded = 0;
    this.dirty = false;
    this.fileExisted = existsSync(this.path);
    if (this.fileExisted && this.mode !== "all") this.load();
    this.active = true;
    stack.push(this);
    return this;
  }

  /** Save the cassette; throw a remembered mismatch unless `raiseErrors` is false. */
  stop({ raiseErrors = true }: { raiseErrors?: boolean } = {}): void {
    const index = stack.lastIndexOf(this);
    if (index !== -1) stack.splice(index, 1);
    this.active = false;
    this.save();
    if (raiseErrors && this.errors.length) throw this.errors[0];
  }

  /** Run `fn` with this cassette, even alongside other cassettes in concurrent tests. */
  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    this.start();
    let result: T;
    try {
      result = await storage.run(this, fn);
    } catch (error) {
      this.stop({ raiseErrors: false });
      throw error;
    }
    this.stop();
    return result;
  }

  private load(): void {
    let data: { version?: number; interactions?: Interaction[] } | null;
    try {
      data = parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      throw new Error(`cassettekit: cannot read cassette ${this.path}: ${String(error)}`);
    }
    const version = data?.version ?? FORMAT_VERSION;
    if (version > FORMAT_VERSION) throw new Error(`cassettekit: ${this.path} has format version ${version}; upgrade cassettekit`);
    for (const interaction of data?.interactions ?? []) {
      this.interactions.push(interaction);
      this.keys.push(this.keyOf(interaction));
      this.used.push(false);
    }
  }

  private save(): void {
    if (this.mode === "update" && this.used.some((u) => !u)) {
      const keep = this.used.map((u, i) => (u ? i : -1)).filter((i) => i !== -1);
      this.interactions = keep.map((i) => this.interactions[i]!);
      this.keys = keep.map((i) => this.keys[i]!);
      this.used = keep.map(() => true);
      this.dirty = true;
    }
    if (!this.dirty) return;
    if (this.interactions.length === 0 && !this.fileExisted) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const text = stringify(
      { version: FORMAT_VERSION, interactions: this.interactions },
      { blockQuote: "literal", lineWidth: 0, aliasDuplicateObjects: false },
    );
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, this.path);
    this.dirty = false;
    writtenPaths.push(this.path);
  }

  // -------------------------------------------------- used by the adapters

  /** The next unused recording for this call; once all are used, record anew
   *  if the cassette may record, else repeat the last one. */
  lookup(call: Call): Interaction | undefined {
    if (!this.canReplay) return undefined;
    const key = this.keyOf(call);
    let lastUsed = -1;
    for (let i = 0; i < this.keys.length; i++) {
      if (this.keys[i] !== key) continue;
      if (!this.used[i]) {
        this.used[i] = true;
        this.played++;
        return this.interactions[i];
      }
      lastUsed = i;
    }
    if (lastUsed !== -1 && this.allowRepeats && !this.canRecord) {
      this.played++;
      return this.interactions[lastUsed];
    }
    return undefined;
  }

  record(interaction: Interaction): void {
    this.interactions.push(interaction);
    this.keys.push(this.keyOf(interaction));
    this.used.push(true);
    this.dirty = true;
    this.recorded++;
  }

  /** Build and remember the error for a call that cannot be replayed or recorded. */
  mismatch(call: Call): CassetteMismatchError {
    const wanted = this.describe(call);
    const lines = [`cassettekit: no recording matches this ${call.kind} call in ${this.path}`, ""];
    lines.push(...wanted.split("\n").slice(0, 40).map((l) => `  ${l}`));

    const candidates = this.interactions.filter((i) => i.kind === call.kind).map((i) => this.describe(i));
    if (candidates.length) {
      const best = candidates.reduce((a, b) => (similarity(b, wanted) > similarity(a, wanted) ? b : a));
      const diff = lineDiff(best, wanted);
      if (diff.length) {
        lines.push("", "Closest recording differs (- recorded, + now):", ...diff.slice(0, 60).map((d) => `  ${d}`));
        if (diff.length > 60) lines.push(`  ... ${diff.length - 60} more diff lines`);
      }
    }
    const why =
      this.mode === "none"
        ? `record mode is 'none' (replay only)${this.fileExisted ? "" : " and the cassette file does not exist"}`
        : "record mode is 'once' and the cassette already exists";
    lines.push(
      "",
      `It was not recorded because ${why}.`,
      `If the change is intended, re-record with ${ENV_VAR}=update and review the cassette diff.`,
    );
    const error = new CassetteMismatchError(lines.join("\n"));
    this.errors.push(error);
    return error;
  }
}

/** MCP params as matched: `_meta` (protocol details, progress tokens) is left out. */
export function keyParams(params: unknown): unknown {
  if (params && typeof params === "object" && !Array.isArray(params) && "_meta" in params) {
    const { _meta, ...rest } = params as Record<string, unknown>;
    return rest;
  }
  return params ?? {};
}

export function cassette(path: string, options?: CassetteOptions): Cassette {
  return new Cassette(path, options);
}
