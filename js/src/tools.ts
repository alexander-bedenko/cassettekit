/**
 * Record and replay the agent's own tools (database lookups, payments, anything
 * with side effects):
 *
 *     const issueRefund = tool("issue_refund", async (orderId: string) => payments.refund(orderId));
 *
 * Outside a cassette the function just runs. Inside one, a call with the same
 * name and arguments returns the recorded result (or throws the recorded
 * error) without running the function.
 */

import { currentCassette, type Cassette, type ToolInteraction } from "./cassette.js";
import { toJsonable } from "./matching.js";

/** Replays a recorded tool error; `name` is the original error's name. */
export class RecordedToolError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

export interface ToolOptions<R> {
  /** Turn a non-JSON result into stored data... */
  dump?: (result: Awaited<R>) => unknown;
  /** ...and back. */
  load?: (stored: unknown) => Awaited<R>;
}

function isPromise(value: unknown): value is Promise<unknown> {
  return !!value && typeof (value as Promise<unknown>).then === "function";
}

export function tool<A extends unknown[], R>(
  name: string,
  fn: (...args: A) => R,
  options: ToolOptions<R> = {},
): (...args: A) => R {
  const dump = options.dump ?? ((r: unknown) => r);

  const replay = (hit: ToolInteraction): R => {
    const settle = () => {
      if (hit.error) throw new RecordedToolError(hit.error.type, hit.error.message);
      return options.load ? options.load(hit.result) : hit.result;
    };
    if (hit.async) {
      try {
        return Promise.resolve(settle()) as R;
      } catch (error) {
        return Promise.reject(error) as R;
      }
    }
    return settle() as R;
  };

  const store = (cas: Cassette, call: Omit<ToolInteraction, "result" | "error">, outcome: { result?: unknown; error?: unknown }) => {
    const entry: ToolInteraction = { ...call };
    if ("error" in outcome) {
      const err = outcome.error as { name?: string; message?: string };
      entry.error = { type: err?.name ?? "Error", message: err?.message ?? String(outcome.error) };
    } else {
      entry.result = toJsonable(dump(outcome.result as Awaited<R>));
    }
    cas.record(entry);
  };

  const wrapped = (...args: A): R => {
    const cas = currentCassette();
    if (!cas) return fn(...args);
    const call = { kind: "tool" as const, name, args: toJsonable(args) };
    const hit = cas.lookup(call);
    if (hit?.kind === "tool") return replay(hit);
    if (!cas.canRecord) throw cas.mismatch(call);

    let result: R;
    try {
      result = fn(...args);
    } catch (error) {
      store(cas, call, { error });
      throw error;
    }
    if (isPromise(result)) {
      return result.then(
        (value) => {
          store(cas, { ...call, async: true }, { result: value });
          return value;
        },
        (error) => {
          store(cas, { ...call, async: true }, { error });
          throw error;
        },
      ) as R;
    }
    store(cas, call, { result });
    return result;
  };
  Object.defineProperty(wrapped, "name", { value: fn.name || name });
  return wrapped;
}
