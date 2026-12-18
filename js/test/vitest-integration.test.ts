/** Runs vitest on a small project that uses cassettekit/vitest, like a user would. */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

const root = resolve(__dirname, "..");
const src = (f: string) => join(root, "src", f).replaceAll("\\", "/");
let project: string;

beforeEach(() => {
  // Inside js/ so that `vitest` resolves from our node_modules.
  project = join(root, "test", `.fixture-${process.pid}-${Date.now()}`);
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "vitest.config.mjs"),
    `export default {
  resolve: { alias: [
    { find: /^cassettekit\\/vitest$/, replacement: ${JSON.stringify(src("vitest.ts"))} },
    { find: /^cassettekit$/, replacement: ${JSON.stringify(src("index.ts"))} },
  ] },
  test: { include: ["*.test.ts"], setupFiles: [${JSON.stringify(src("setup.ts"))}] },
};
`,
  );
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

const AGENT_TEST = (query: string) => `
import { describe } from "vitest";
import { test, tool, withCassette } from "cassettekit/vitest";

const search = tool("search", (q: string) => ({ hits: [q.toUpperCase()] }));

test("marker-less default", ({ expect }) => {
  expect(search("${query}")).toEqual({ hits: ["${query.toUpperCase()}"] });
});

describe("refunds", () => {
  test("nested name", ({ cassette, expect }) => {
    search("nested");
    expect(cassette.path.replaceAll("\\\\", "/")).toMatch(/__cassettes__\\/agent\\.test\\.ts\\/refunds_nested_name\\.yaml$/);
  });
});

test("explicit path", withCassette("custom/explicit.yaml", () => {
  search("explicit");
}));

test("no calls, no file", () => {});
`;

function runVitest(env: Record<string, string> = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST") && k !== "NODE_OPTIONS" && k !== "CI"));
  const out = join(project, "report.json");
  const result = spawnSync(
    process.execPath,
    [join(root, "node_modules", "vitest", "vitest.mjs"), "run", "--root", project, "--reporter=json", `--outputFile=${out}`],
    { cwd: project, env: { ...clean, ...env }, encoding: "utf8" },
  );
  if (!existsSync(out)) throw new Error(`vitest did not run:\n${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(readFileSync(out, "utf8"));
  rmSync(out);
  const tests = report.testResults.flatMap((f: any) => f.assertionResults);
  return {
    passed: tests.filter((t: any) => t.status === "passed").length,
    failed: tests.filter((t: any) => t.status === "failed").length,
    failures: tests.filter((t: any) => t.status === "failed").flatMap((t: any) => t.failureMessages),
    fileErrors: report.testResults.map((f: any) => f.message).filter(Boolean),
    stdout: result.stdout + result.stderr,
  };
}

const cassettes = () => join(project, "__cassettes__", "agent.test.ts");

test("records, then replays in replay-only mode", () => {
  writeFileSync(join(project, "agent.test.ts"), AGENT_TEST("hello"));
  const first = runVitest();
  expect(first.failures).toEqual([]);
  expect([first.passed, first.failed]).toEqual([4, 0]);
  expect(existsSync(join(cassettes(), "marker-less_default.yaml"))).toBe(true);
  expect(existsSync(join(cassettes(), "refunds_nested_name.yaml"))).toBe(true);
  expect(existsSync(join(project, "custom", "explicit.yaml"))).toBe(true);
  expect(existsSync(join(cassettes(), "no_calls_no_file.yaml"))).toBe(false);

  const second = runVitest({ CASSETTEKIT_RECORD_MODE: "none" });
  expect([second.passed, second.failed]).toEqual([4, 0]);
});

test("a changed call fails once, with the diff", () => {
  writeFileSync(join(project, "agent.test.ts"), AGENT_TEST("hello"));
  runVitest();
  writeFileSync(join(project, "agent.test.ts"), AGENT_TEST("changed"));
  const result = runVitest({ CASSETTEKIT_RECORD_MODE: "none" });
  expect([result.passed, result.failed]).toEqual([3, 1]);
  expect(result.failures).toHaveLength(1); // not reported again at teardown
  expect(result.failures[0]).toContain("no recording matches this tool call");
  expect(result.failures[0]).toMatch(/-\s+"hello"/);
  expect(result.failures[0]).toMatch(/\+\s+"changed"/);
});

test("update mode fixes it", () => {
  writeFileSync(join(project, "agent.test.ts"), AGENT_TEST("hello"));
  runVitest();
  writeFileSync(join(project, "agent.test.ts"), AGENT_TEST("changed"));
  expect(runVitest({ CASSETTEKIT_RECORD_MODE: "update" }).failed).toBe(0);
  const text = readFileSync(join(cassettes(), "marker-less_default.yaml"), "utf8");
  expect(text).toContain("changed");
  expect(text).not.toContain("hello");
  expect(runVitest({ CASSETTEKIT_RECORD_MODE: "none" }).failed).toBe(0);
});

test("a swallowed mismatch still fails the test", () => {
  writeFileSync(
    join(project, "agent.test.ts"),
    `
import { test, tool } from "cassettekit/vitest";
const t = tool("t", (x: number) => x);
test("swallows", () => {
  try { t(1); } catch {}
});
`,
  );
  const result = runVitest({ CASSETTEKIT_RECORD_MODE: "none" });
  expect(result.failed).toBe(1);
  expect(result.failures[0]).toContain("CassetteMismatchError");
});
