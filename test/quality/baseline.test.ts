// Which errors were already there: the failing checks run again on the base
// checkpoint's files, and answers are kept by tree.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shadowDir, snapshot } from "../../src/checkpoints/git.ts";
import { runGateChecks } from "../../src/quality/baseline.ts";
import type { GateRun } from "../../src/quality/run.ts";
import { checkFolders } from "../../src/sandbox/check-policy.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-quality-base-")));
const home = join(root, "home");
const ws = join(home, "ws");
const configFile = join(root, "quality.json");
const checkpoints = { storeRoot: join(home, ".desk-checkpoints") };
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const memory = { timeouts: new Map(), results: new Map() };
let exports = 0;
let runs = 0;
let base = "";
let tree = "";

function write(path: string, text: string) {
  mkdirSync(join(ws, path, ".."), { recursive: true });
  writeFileSync(join(ws, path), text);
}

function script(name: string, lines: string[]) {
  write(`node_modules/.bin/${name}`, `#!/bin/sh\n${lines.join("\n")}\nexit 0\n`);
  chmodSync(join(ws, "node_modules/.bin", name), 0o755);
}

// What git.ts will do for the gate: the checkpoint's files, straight from the shadow repo.
async function exportBase(commit: string, folder: string) {
  exports++;
  const archive = 'git --git-dir="$1" archive "$2" | tar -x -C "$3"';
  execFileSync("/bin/sh", ["-c", archive, "sh", shadowDir(ws, checkpoints.storeRoot), commit, folder]);
}

const CHECKS = {
  // A whole-project check. It needs its dependencies, and must not find a .env.
  types: { argv: ["types"], parser: "tsc", tags: ["@typecheck"], env: { RUNS: "{cache}/runs" } },
  lint: { argv: ["lint", "{files}"], parser: "lines", tags: ["@lint"] },
  clean: { argv: ["lint"], parser: "lines", tags: ["@clean"] },
};

beforeAll(async () => {
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  script("types", [
    'echo run >> "$RUNS"',
    '[ -e node_modules/.bin/types ] && ! [ -s .env ] && grep -q BROKEN old.ts && echo "old.ts(1,1): error TS1: was always broken"',
    'grep -q "b: string" lib.ts && echo "caller.ts(2,1): error TS2: lib wants a string"',
  ]);
  script("lint", ['for file in "$@"; do grep -q TODO "$file" && echo "$file:1: has a todo"; done']);
  writeFileSync(configFile, JSON.stringify({ checks: CHECKS }));
  write("old.ts", "// BROKEN\n");
  write("lib.ts", "export function f(a: number) {}\n");
  write("caller.ts", 'import { f } from "./lib";\nf(1);\n');
  write("kept.ts", "// TODO one\n");
  write(".env", "TOKEN=ENV-SECRET\n");
  base = await snapshot(ws, checkpoints);
  write("lib.ts", "export function f(b: string) {}\n");
  write("kept.ts", "// TODO one\nexport {};\n");
  write("fresh.ts", "// TODO two\n");
  tree = await snapshot(ws, checkpoints);
});

afterAll(() => {
  process.env.HOME = savedHome;
  const made = ["types", "lint", "clean", "tests-near", "hang"].map((id) => checkFolders(ws, "cleanup", id));
  for (const folder of [root, ...made.flatMap((folders) => [folders.runTmp, folders.cacheDir])]) rmSync(folder, { recursive: true, force: true });
});

async function gateRun(tags: string[], at = tree) {
  const gate: GateRun = { run: `b${process.pid}n${runs++}`, workspace: ws, base, tree: at, tags, tests: "near", seconds: 60, rules: { owner: [{ tool: "check", effect: "allow" }], thread: [] } };
  const results = await runGateChecks(gate, { ...memory, checkpoints, configFile, path: "", codeChecks: [], exportBase });
  return results.map((result) => ({ check: result.check, status: result.status, said: result.findings.map((finding) => `${finding.path} ${finding.status}`) }));
}

const typeRuns = () => readFileSync(join(checkFolders(ws, "cleanup", "types").cacheDir, "runs"), "utf8").split("\n").length - 1;

describe.skipIf(noSandbox)("the baseline", () => {
  test("an error present at the base is pre-existing; one the change caused in an unchanged file is new", async () => {
    expect(await gateRun(["@typecheck", "@lint"])).toEqual([
      { check: "types", status: "failed", said: ["old.ts pre-existing", "caller.ts new"] },
      // fresh.ts did not exist at the base, so only kept.ts was linted there.
      { check: "lint", status: "failed", said: ["fresh.ts new", "kept.ts pre-existing"] },
    ]);
    expect(exports).toBe(2);
    expect(typeRuns()).toBe(2);
  });

  test("a second run on the same tree is a cache hit, here and at the base", async () => {
    const again = await gateRun(["@typecheck"]);
    expect(again).toEqual([{ check: "types", status: "failed", said: ["old.ts pre-existing", "caller.ts new"] }]);
    expect([exports, typeRuns()]).toEqual([2, 2]);
  });

  test("a clean run asks nothing of the base, and a new tree runs the check but not its baseline", async () => {
    expect(await gateRun(["@clean"])).toEqual([{ check: "clean", status: "passed", said: [] }]);
    expect(exports).toBe(2);
    write("lib.ts", "export function f(a: number) {}\n// reverted\n");
    const reverted = await gateRun(["@typecheck"], await snapshot(ws, checkpoints));
    expect(reverted).toEqual([{ check: "types", status: "failed", said: ["old.ts pre-existing"] }]);
    expect([exports, typeRuns()]).toEqual([2, 3]);
  });

  test("when the base can't be exported, the errors stay unmarked", async () => {
    const gate: GateRun = { run: `b${process.pid}broken`, workspace: ws, base, tags: ["@lint"], tests: "near", seconds: 60, rules: { owner: [{ tool: "check", effect: "allow" }], thread: [] } };
    const deps = { timeouts: new Map(), results: new Map(), checkpoints, configFile, path: "", codeChecks: [], exportBase: () => Promise.reject(new Error("no shadow repo")) };
    const [lint] = await runGateChecks(gate, deps);
    expect(lint!.findings.map((finding) => finding.status)).toEqual([undefined, undefined]);
  });

  test("the base's run ends at the gate's one deadline, and its time is counted", async () => {
    // Fails at once on the live files; on the base's copy, which has no fresh.ts, it hangs.
    script("hang", ["[ -e fresh.ts ] || sleep 60", 'echo "kept.ts:1: bad"', "exit 1"]);
    writeFileSync(configFile, JSON.stringify({ checks: { hang: { argv: ["hang"], parser: "lines", tags: ["@hang"], timeout: 12 } } }));
    const gate: GateRun = { run: `b${process.pid}hang`, workspace: ws, base, tags: ["@hang"], tests: "near", seconds: 4, rules: { owner: [{ tool: "check", effect: "allow" }], thread: [] } };
    const started = Date.now();
    const [hang] = await runGateChecks(gate, { timeouts: new Map(), results: new Map(), checkpoints, configFile, path: "", codeChecks: [], exportBase });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(hang).toMatchObject({ status: "failed", findings: [{ path: "kept.ts" }] });
    expect(hang!.findings[0]!.status).toBeUndefined();
    expect(hang!.ms).toBeGreaterThan(1000);
  });
});
