// One gate run's checks: scoped to the change, allowed by the owner's rules,
// side by side. The fake checks are scripts in the workspace's node_modules.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../../src/checkpoints/git.ts";
import type { QualityCheck } from "../../src/quality/check.ts";
import { type GateRun, runChecks, type Timeouts } from "../../src/quality/run.ts";
import { checkFolders } from "../../src/sandbox/check-policy.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import type { PermissionRule } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-quality-gate-")));
const home = join(base, "home");
const ws = join(home, "ws");
const configFile = join(base, "quality.json");
const checkpoints = { storeRoot: join(home, ".desk-checkpoints") };
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const allowCheck: PermissionRule[] = [{ tool: "check", effect: "allow" }];
// The tests near a change are found with rg. rg is optional (macOS and
// GitHub's runner image ship without it), and without it the gate runs the
// whole suite, which its own test below covers; so the tests that need the
// search skip there.
const noRg = Bun.which("rg") === null;
let runs = 0;

function write(path: string, text: string) {
  mkdirSync(join(ws, path, ".."), { recursive: true });
  writeFileSync(join(ws, path), text);
}

// Each script prints one finding per argument, so a result shows what it was given.
function script(name: string, body: string) {
  write(`node_modules/.bin/${name}`, `#!/bin/sh\n${body}\n`);
  chmodSync(join(ws, "node_modules/.bin", name), 0o755);
}

const CHECKS = {
  lint: { argv: ["lint", "{files}"], parser: "lines", tags: ["@lint"] },
  tests: { argv: ["lint", "{tests}"], parser: "lines", tags: ["@tests"] },
  format: { argv: ["lint", "{files}"], parser: "lines", tags: ["@format"], writes: true },
  scan: { argv: ["lint", "{files}"], parser: "lines", tags: ["@security"] },
};

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  script("lint", '[ $# -gt 0 ] || set -- suite; for file in "$@"; do echo "$file:1: found"; done; exit 1');
  script("slow", '[ "$1" = fast ] || sleep 30');
  write("src/lib.ts", "export const lib = 1;\n");
  write("src/gone.ts", "export const gone = 1;\n");
  write("src/lonely.ts", "export const lonely = 1;\n");
  write("test/lib.test.ts", 'import { lib } from "../src/lib.ts";\n');
  write("test/lonely-notes.ts", 'import { lonely } from "../src/lonely.ts";\n');
  write("test/other.test.ts", 'import { other } from "../src/other.ts";\n');
  writeFileSync(configFile, JSON.stringify({ checks: CHECKS }));
});

afterAll(() => {
  process.env.HOME = savedHome;
  const caches = ["lint", "tests", "slow", "tests-near", "rules", "blame"].map((id) => checkFolders(ws, "cleanup", id));
  for (const folder of [base, ...caches.flatMap((made) => [made.runTmp, made.cacheDir])]) rmSync(folder, { recursive: true, force: true });
});

const timeouts: Timeouts = new Map();
const rules: QualityCheck = {
  id: "rules",
  title: "Rules",
  tags: ["@rules"],
  applies: async () => ({ found: "built in" }),
  run: async (input) => ({ status: "passed", summary: input.changed.join(" "), findings: [] }),
};

async function gateRun(base: string, fields: Partial<GateRun> = {}) {
  const gate: GateRun = { run: `g${process.pid}n${runs++}`, workspace: ws, base, tags: ["@lint", "@tests", "@format", "@rules"], tests: "near", seconds: 60, rules: { owner: allowCheck, thread: [] }, ...fields };
  const results = await runChecks(gate, { timeouts, results: new Map(), checkpoints, configFile, path: "", codeChecks: [rules] });
  return results.map((result) => ({ check: result.check, status: result.status, summary: result.summary, said: result.findings.map((finding) => finding.path ?? finding.message) }));
}

describe.skipIf(noSandbox)("a gate run", () => {
  test("runs nothing when no file changed", async () => {
    expect(await gateRun(await snapshot(ws, checkpoints))).toEqual([]);
  });

  test.skipIf(noRg)("gives each check the changed files that are left and the tests that import them", async () => {
    const before = await snapshot(ws, checkpoints);
    write("src/lib.ts", "export const lib = 2;\n");
    rmSync(join(ws, "src/gone.ts"));
    const results = await gateRun(before);
    expect(results.map((result) => [result.check, result.status])).toEqual([["lint", "failed"], ["tests", "failed"], ["format", "skipped"], ["rules", "passed"]]);
    expect(results[0]!.said).toEqual(["src/lib.ts"]);
    expect(results[1]!.said).toEqual(["test/lib.test.ts"]);
    expect(results[2]!.summary).toBe("it writes files, and checks run with the workspace read-only");
    expect(results[3]!.summary).toBe("src/gone.ts src/lib.ts");
  });

  test.skipIf(noRg)("says when no test covers the change, and runs the whole suite when asked", async () => {
    const before = await snapshot(ws, checkpoints);
    write("src/lonely.ts", "export const lonely = 2;\n");
    const near = await gateRun(before, { tags: ["@tests"] });
    expect(near).toEqual([{ check: "tests", status: "skipped", summary: "no tests cover these files", said: ["no tests cover these files"] }]);
    const all = await gateRun(before, { tags: ["@tests"], tests: "all" });
    expect(all).toMatchObject([{ check: "tests", status: "failed", said: ["suite"] }]);
  });

  test("without rg it can't tell which tests are near, so it runs them all, never none", async () => {
    const before = await snapshot(ws, checkpoints);
    write("src/lib.ts", "export const lib = 5;\n");
    const savedPath = process.env.PATH;
    process.env.PATH = join(base, "no-programs-here");
    try {
      const results = await gateRun(before, { tags: ["@tests"] });
      expect(results).toMatchObject([{ check: "tests", status: "failed", said: ["suite"] }]);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  test("an owner rule that makes run_command ask skips every check, with the reason", async () => {
    const before = await snapshot(ws, checkpoints);
    write("src/lib.ts", "export const lib = 3;\n");
    const asking: PermissionRule[] = [...allowCheck, { tool: "run_command", effect: "ask" }];
    const results = await gateRun(before, { tags: ["@lint", "@rules"], rules: { owner: asking, thread: [] } });
    expect(results.map((result) => result.status)).toEqual(["skipped", "skipped"]);
    expect(results[0]!.summary).toBe("your rules don't let run_command run `lint ./src/lib.ts` without asking, and a check never asks");
    // Without the built-in row that DC adds, `check` itself still asks.
    const builtinsOnly = await gateRun(before, { tags: ["@lint"], rules: { owner: [], thread: [] } });
    expect(builtinsOnly[0]!.summary).toStartWith("your rules don't let check run");
    const onlyThatFile: PermissionRule[] = [...allowCheck, { tool: "run_command", match: "lint *", effect: "deny" }];
    expect((await gateRun(before, { tags: ["@lint"], rules: { owner: onlyThatFile, thread: [] } }))[0]!.status).toBe("skipped");
  });

  test("two timeouts in a row pause a check, and changing its definition runs it again", async () => {
    const before = await snapshot(ws, checkpoints);
    write("src/lib.ts", "export const lib = 4;\n");
    const slow = (argv: string[]) => writeFileSync(configFile, JSON.stringify({ checks: { slow: { argv, parser: "exit-code", tags: ["@slow"], timeout: 1 } } }));
    slow(["slow"]);
    const statuses: string[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await gateRun(before, { tags: ["@slow"] }))[0]!.status);
    expect(statuses).toEqual(["timeout", "timeout", "skipped"]);
    const paused = await gateRun(before, { tags: ["@slow"] });
    expect(paused[0]!.summary).toBe("paused after two timeouts; run it with `check`, or raise its timeout");
    slow(["slow", "fast"]);
    expect((await gateRun(before, { tags: ["@slow"] }))[0]!.status).toBe("passed");
    expect(timeouts.size).toBe(0);
  });

  test("the re-run of failed tests is put to the owner's rules too", async () => {
    const before = await snapshot(ws, checkpoints);
    write("unit.test.ts", "// changed\n");
    // The runner logs what it was given, and blames a file it was never given.
    script("blame", 'echo "$*" >> "$LOG"; echo "integration/db.test.ts:1: failed"; exit 1');
    const blame = { argv: ["blame", "{tests}"], parser: "lines", tags: ["@tests"], env: { LOG: "{cache}/log" } };
    writeFileSync(configFile, JSON.stringify({ checks: { blame } }));
    const denying: PermissionRule[] = [...allowCheck, { tool: "run_command", match: "*integration*", effect: "deny" }];
    const results = await gateRun(before, { tags: ["@tests"], rules: { owner: denying, thread: [] } });
    expect(results).toMatchObject([{ check: "blame", status: "failed", said: ["integration/db.test.ts"] }]);
    const log = join(checkFolders(ws, "cleanup", "blame").cacheDir, "log");
    expect(readFileSync(log, "utf8")).toBe("./unit.test.ts\n");
  });
});
