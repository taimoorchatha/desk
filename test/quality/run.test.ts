// Fake checks: a definition whose argv is a tiny script printing fixed output.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckInput, QualityCheck } from "../../src/quality/check.ts";
import type { CheckDefinition } from "../../src/quality/definitions.ts";
import { type CommandCheck, runCode, runCommand, runWithRetry } from "../../src/quality/run.ts";
import { checkFolders } from "../../src/sandbox/check-policy.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-quality-run-")));
const home = join(base, "home");
const ws = join(home, "ws");
const secret = join(base, "secret.xml");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const caches: string[] = [];
let runs = 0;

beforeAll(() => {
  mkdirSync(join(ws, "bin"), { recursive: true });
  writeFileSync(join(ws, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(ws, ".env"), "TOKEN=ENV-SECRET\n");
  writeFileSync(join(ws, "bin", "tool"), '#!/bin/sh\necho "a.ts(1,1): error TS1: $1 $BUILD $TMPDIR"\nexit 2\n');
  chmodSync(join(ws, "bin", "tool"), 0o755);
  writeFileSync(secret, '<testsuites><testcase name="REPORT-SECRET" file="x.test.ts"><failure message="m"/></testcase></testsuites>');
  process.env.HOME = home;
});

afterAll(() => {
  process.env.HOME = savedHome;
  for (const folder of [base, ...caches]) rmSync(folder, { recursive: true, force: true });
});

// The cache folder outlives a run by design, so the tests remove it at the end.
function cacheOf(id: string): string {
  const { runTmp, cacheDir } = checkFolders(ws, "cleanup", id);
  rmSync(runTmp, { recursive: true });
  caches.push(cacheDir);
  return cacheDir;
}

function fake(script: string, extra: Partial<CheckDefinition> = {}, id = "fake"): CommandCheck {
  cacheOf(id);
  return { id, definition: { title: "Fake", argv: ["/bin/sh", "-c", script], parser: "exit-code", tags: ["@lint"], ...extra } };
}

const spot = (ms = 20_000) => ({ run: `t${process.pid}n${runs++}`, workspace: ws, deadline: Date.now() + ms });
const none = { files: [], tests: [] };
const allowed = { owner: [{ tool: "check", effect: "allow" as const }], thread: [] };

describe.skipIf(noSandbox)("one check", () => {
  test("runs the found binary with its run folder and cache in place, then deletes the run folder", async () => {
    const check = fake("", { argv: ["tool", "--out={tmp}/out.json"], parser: "tsc", env: { BUILD: "{cache}/build" } });
    const outcome = await runCommand({ ...check, binary: join(ws, "bin", "tool") }, none, spot());
    expect(outcome).toMatchObject({ status: "failed", summary: "1 error in 1 file", findings: [{ path: "a.ts", line: 1, rule: "TS1" }] });
    const [out, build, tmp] = outcome.findings[0]!.message.split(" ");
    expect(out).toBe(`--out=${tmp}/out.json`);
    expect(build).toBe(`${caches.at(-1)}/build`);
    expect(tmp).toContain("/desk-check-t");
    expect(existsSync(tmp!)).toBe(false);
  });

  test("a refused write and a localhost EPERM are blocked, and a plain failure is failed", async () => {
    const write = await runCommand(fake("echo x > made.txt"), none, spot());
    expect(write.status).toBe("blocked");
    expect(write.summary).toStartWith("blocked by the sandbox (");
    expect(existsSync(join(ws, "made.txt"))).toBe(false);
    const socket = await runCommand(fake("echo 'error: connect EPERM 127.0.0.1:3000' >&2; exit 1"), none, spot());
    expect(socket.status).toBe("blocked");
    expect((await runCommand(fake("echo 'expected 1, got 2' >&2; exit 1"), none, spot())).status).toBe("failed");
    expect((await runCommand(fake("echo 'mentions EPERM, and passes'"), none, spot())).status).toBe("passed");
  });

  test("a test the sandbox stopped doesn't hide a real failure beside it", async () => {
    const real = '<testcase name="adds" file="math.test.ts"><failure message="expected 4, got 5"/></testcase>';
    const denied = '<testcase name="serves" file="server.test.ts"><failure message="connect EPERM 127.0.0.1:3000"/></testcase>';
    const report = (cases: string, printed = "") => {
      const script = `echo '<testsuites>${cases}</testsuites>' > "$TMPDIR/junit.xml"; echo '${printed}'; exit 1`;
      return fake(script, { parser: "junit", report: "junit.xml" });
    };
    const mixed = await runCommand(report(real + denied), none, spot());
    expect(mixed).toMatchObject({ status: "failed", summary: "1 error and 1 other finding in 2 files" });
    expect(mixed.findings).toMatchObject([
      { path: "math.test.ts", severity: "error" },
      { path: "server.test.ts", severity: "warning" },
    ]);
    expect(mixed.findings[1]!.message).toStartWith("blocked by the sandbox: ");
    expect((await runCommand(report(denied), none, spot())).status).toBe("blocked");
    // A word in the output is not a denial when the report says what failed.
    const wordy = await runCommand(report(real, "expected error code EPERM, as the test wanted"), none, spot());
    expect(wordy).toMatchObject({ status: "failed", findings: [{ severity: "error" }] });
  });

  test("a blocked check says so when the folder it ran in has a .env file desk hides", async () => {
    // What Bun prints on macOS when it may not read the .env it loads by itself.
    const bun = "echo 'error: An internal error occurred (EPERM)' >&2; exit 1";
    const here = await runCommand(fake(bun), none, spot());
    expect(here.status).toBe("blocked");
    expect(here.summary).toContain("has a .env file that desk hides from checks");
    expect(here.summary).toContain("--no-env-file");
    const elsewhere = await runCommand(fake(bun), none, { ...spot(), cwd: join(ws, "bin") });
    expect(elsewhere.summary).toBe("blocked by the sandbox (EPERM); checks run with the workspace read-only and no network");
  });

  test("a check past its deadline is a timeout, never a failure", async () => {
    const outcome = await runCommand(fake("sleep 30"), none, spot(400));
    expect(outcome).toMatchObject({ status: "timeout", findings: [] });
  });

  test("a report the check made a link to a file outside is never read", async () => {
    const check = fake(`ln -s ${secret} "$TMPDIR/junit.xml"; exit 1`, { parser: "junit", report: "junit.xml" });
    const outcome = await runCommand(check, none, spot());
    expect(outcome.status).toBe("error");
    expect(JSON.stringify(outcome)).not.toContain("REPORT-SECRET");
  });

  // The script fails test a only the first time it runs, and b when asked to.
  function tests(failB: boolean, id: string): CommandCheck {
    const failure = (name: string, why: string) => `<testcase name=\\"${name}\\" file=\\"${name}.test.ts\\"><failure message=\\"${why}\\"/></testcase>`;
    const script = [
      `if [ -f "$SEEN" ]; then a=""; else a="${failure("a", "boom")}"; fi`,
      'echo "$@" >> "$SEEN"',
      `echo "<testsuites>$a${failB ? failure("b", "always") : ""}</testsuites>" > "$TMPDIR/junit.xml"`,
      failB ? "exit 1" : '[ -z "$a" ]',
    ].join("\n");
    return fake("", { argv: ["/bin/sh", "-c", script, "sh", "{tests}"], parser: "junit", report: "junit.xml", tags: ["@tests"], env: { SEEN: "{cache}/seen" } }, id);
  }

  test("a test that fails, then passes when its file runs again, is flaky", async () => {
    const outcome = await runWithRetry(tests(true, "flaky-one"), { files: [], tests: ["a.test.ts", "b.test.ts", "c.test.ts"] }, spot(), allowed);
    expect(outcome.status).toBe("failed");
    expect(outcome.findings).toMatchObject([
      { path: "a.test.ts", severity: "warning", status: "flaky" },
      { path: "b.test.ts", severity: "error" },
    ]);
    expect(outcome.findings[1]!.status).toBeUndefined();
    // Only the files that failed ran again.
    expect(readFileSync(join(caches.at(-1)!, "seen"), "utf8")).toBe("./a.test.ts ./b.test.ts ./c.test.ts\n./a.test.ts ./b.test.ts\n");
    const onlyFlaky = await runWithRetry(tests(false, "flaky-two"), { files: [], tests: ["a.test.ts"] }, spot(), allowed);
    expect(onlyFlaky).toMatchObject({ status: "passed", findings: [{ severity: "warning", status: "flaky" }] });
    // $$ differs in each run: a test that fails twice with other words still failed.
    const wordy = { argv: ["/bin/sh", "-c", 'echo "a.test.ts:1: took $$ ms"; exit 1', "sh", "{tests}"], parser: "lines" as const, tags: ["@tests"] };
    const twice = await runWithRetry(fake("", wordy), { files: [], tests: ["a.test.ts"] }, spot(), allowed);
    expect(twice).toMatchObject({ status: "failed", findings: [{ severity: "error" }] });
  });

  test("a code check reads like read_file, spawns in the sandbox, and can't break the run", async () => {
    const config = { levels: {}, checks: {}, reviewers: [], houseRules: {}, problems: [] };
    const input: CheckInput = { workspace: ws, base: "b0", changed: ["a.ts"], scope: "changed", applies: { found: "built in" }, added: [], removed: [], config };
    const seen: string[] = [];
    const code: QualityCheck = {
      id: "code",
      title: "Code",
      tags: ["@rules"],
      applies: async () => ({ found: "built in" }),
      async run(_input, ctx) {
        seen.push(await ctx.read("a.ts"));
        for (const path of [".env", "../../secret.xml"]) seen.push(await ctx.read(path).catch(() => `refused ${path}`));
        const { spawn } = ctx;
        seen.push((await spawn(["/bin/sh", "-c", "echo ran; echo x > made.txt"])).stdout);
        return { status: "passed", summary: "no problems", findings: [] };
      },
    };
    cacheOf("code");
    expect((await runCode(code, input, spot())).status).toBe("passed");
    expect(seen).toEqual(["export const a = 1;\n", "refused .env", "refused ../../secret.xml", "ran\n"]);
    expect(existsSync(join(ws, "made.txt"))).toBe(false);
    const broken = { ...code, run: async () => Promise.reject(new Error("no such rule")) };
    expect(await runCode(broken, input, spot())).toMatchObject({ status: "error", summary: "code broke: no such rule", findings: [{ severity: "warning" }] });
  });

  test("a code check's second process can't write the workspace after its first swapped the run folder", async () => {
    // A workspace of its own: with a .env in it, the link would be refused for overlapping a hidden file.
    const bare = join(home, "bare");
    mkdirSync(bare);
    writeFileSync(join(bare, "a.ts"), "export const a = 1;\n");
    const twice: QualityCheck = {
      id: "twice",
      title: "Twice",
      tags: ["@rules"],
      applies: async () => ({ found: "built in" }),
      async run(_input, ctx) {
        const { spawn } = ctx;
        await spawn(["/bin/sh", "-c", `rm -rf "${ctx.tmp}" && ln -s "${bare}" "${ctx.tmp}"`]);
        await spawn(["/bin/sh", "-c", `echo x >> "${bare}/a.ts"`]);
        return { status: "passed", summary: "no problems", findings: [] };
      },
    };
    const folders = checkFolders(bare, `t${process.pid}twice`, "twice");
    caches.push(folders.cacheDir);
    await runCode(twice, {} as CheckInput, { run: `t${process.pid}twice`, workspace: bare, deadline: Date.now() + 20_000 });
    expect(readFileSync(join(bare, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(existsSync(folders.runTmp)).toBe(false);
  });
});
