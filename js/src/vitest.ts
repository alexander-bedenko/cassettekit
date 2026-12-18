/**
 * vitest integration.
 *
 *     // vitest.config.ts
 *     export default defineConfig({ test: { setupFiles: ["cassettekit/setup"] } });
 *
 *     // agent.test.ts
 *     import { test } from "cassettekit/vitest";
 *
 *     test("refunds the order", async ({ cassette, expect }) => {
 *       const result = await agent.run("Refund order 123");
 *       expect(result.toolCalls[0].name).toBe("issue_refund");
 *     });
 *
 * Every test gets a cassette at `__cassettes__/<test file>/<test name>.yaml`
 * next to the test file; it is written only if the test made calls.
 */

import { basename, dirname, join } from "node:path";
import { test as baseTest, type TestContext } from "vitest";

import { Cassette, type CassetteOptions } from "./cassette.js";
import "./index.js";

type Task = TestContext["task"];

/** Cassette folder next to each test file. */
export let cassetteDir = "__cassettes__";

export function setCassetteDir(dir: string): void {
  cassetteDir = dir;
}

function testName(task: Task): string {
  const parts: string[] = [task.name];
  for (let suite = task.suite; suite && suite.name; suite = suite.suite) parts.unshift(suite.name);
  return parts.join(" > ");
}

/** `<dir of test file>/__cassettes__/<test file>/<suite > test>.yaml` */
export function defaultCassettePath(task: Task): string {
  const file = task.file?.filepath ?? task.file?.name ?? "unknown";
  const name = testName(task).replace(/[^\w.\-]+/g, "_").replace(/^_+|_+$/g, "");
  return join(dirname(file), cassetteDir, basename(file), `${name}.yaml`);
}

function failed(task: Task): boolean {
  return task.result?.state === "fail" || (task.result?.errors?.length ?? 0) > 0;
}

async function runWith<T>(cas: Cassette, task: Task, body: () => Promise<T>): Promise<T> {
  cas.start();
  try {
    return await body();
  } finally {
    // A mismatch the test already failed on is not reported twice.
    cas.stop({ raiseErrors: !failed(task) });
  }
}

/** vitest's `test` with a `cassette` fixture that every test uses. */
export const test = baseTest.extend<{ cassette: Cassette }>({
  cassette: [
    async ({ task }, use) => {
      const cas = new Cassette(defaultCassettePath(task));
      await runWith(cas, task, () => use(cas));
    },
    { auto: true },
  ],
});

export const it = test;

/**
 * For plain vitest `test`/`it`, or to pass options to one test:
 *
 *     test("x", withCassette({ ignoreBodyFields: ["metadata"] }, async () => { ... }));
 *     test("y", withCassette("fixtures/y.yaml", async () => { ... }));
 */
export function withCassette<C extends { task: Task }>(
  pathOrOptions: string | CassetteOptions | ((context: C) => unknown),
  maybeFn?: ((context: C) => unknown) | CassetteOptions,
  maybeFn2?: (context: C) => unknown,
): (context: C) => Promise<unknown> {
  let path: string | undefined;
  let options: CassetteOptions = {};
  let fn: (context: C) => unknown;
  if (typeof pathOrOptions === "function") fn = pathOrOptions;
  else if (typeof pathOrOptions === "string") {
    path = pathOrOptions;
    if (typeof maybeFn === "function") fn = maybeFn;
    else {
      options = maybeFn ?? {};
      fn = maybeFn2!;
    }
  } else {
    options = pathOrOptions;
    fn = maybeFn as (context: C) => unknown;
  }
  // No declared parameters: vitest reads the first parameter's source to pick
  // fixtures and rejects anything but `{ ... }`. The context still arrives.
  return async function () {
    // eslint-disable-next-line prefer-rest-params
    const context = arguments[0] as C;
    const cas = new Cassette(path ?? defaultCassettePath(context.task), options);
    await runWith(cas, context.task, async () => fn(context));
  } as (context: C) => Promise<unknown>;
}

export { Cassette, CassetteMismatchError, cassette, configureCassettes } from "./cassette.js";
export { tool } from "./tools.js";
