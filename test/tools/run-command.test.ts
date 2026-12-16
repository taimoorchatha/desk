import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import type { ToolCtx } from "../../src/types.ts";
import { runTool } from "../../src/tools/registry.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";

const ws = realpathSync(mkdtempSync(join(tmpdir(), "desk-run-")));
const thread = `t-${process.pid}`;
afterAll(() => {
  rmSync(ws, { recursive: true, force: true });
  rmSync(join(tmpdir(), `desk-${thread}`), { recursive: true, force: true });
});

function ctx(signal = new AbortController().signal): ToolCtx {
  return { workspace: ws, thread, signal, seen: new Map() };
}

function run(input: Record<string, unknown>, c = ctx()) {
  return runCommandTool.run(runCommandTool.parse(input), c);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(20);
}

test("a nonzero exit code is shown, not an error", async () => {
  const result = await run({ command: "echo hi; echo oops >&2; exit 3" });
  expect(result.isError).toBe(false);
  expect(result.output).toBe("Exit code 3.\n\nstdout:\nhi\n\n\nstderr:\noops\n");
  const display = { type: "command", command: "echo hi; echo oops >&2; exit 3", exitCode: 3, stdout: "hi\n", stderr: "oops\n" };
  expect(result.display).toEqual({ ...display, sandboxed: true, network: false } as typeof result.display);
});

// Unsandboxed, nothing cuts the network, so the badge must not say it is off.
test("an unsandboxed command is recorded as having network", async () => {
  const saved = config.unsandboxed;
  config.unsandboxed = true;
  try {
    const result = await run({ command: "echo hi" });
    expect(result.display).toMatchObject({ sandboxed: false, network: true });
  } finally {
    config.unsandboxed = saved;
  }
});

test("runs in the workspace folder", async () => {
  const result = await run({ command: "pwd" });
  expect(result.output).toBe(`Exit code 0.\n\nstdout:\n${ws}\n`);
});

test("ANTHROPIC_API_KEY is not in the command's environment", async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-must-not-leak";
  try {
    const result = await run({ command: "env" });
    expect(result.output).not.toContain("ANTHROPIC_API_KEY");
    expect(result.output).not.toContain("sk-must-not-leak");
    expect(result.output).toContain("PATH=");
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
});

test("the timeout kills sleep 30", async () => {
  const started = Date.now();
  const result = await run({ command: "sleep 30", timeout_s: 0.3 });
  expect(Date.now() - started).toBeLessThan(3000);
  expect(result.isError).toBe(true);
  expect(result.output).toBe("Timed out after 0.3 s and was killed.");
});

test("an abort kills a child in the group", async () => {
  const pidFile = join(ws, "child.pid");
  const controller = new AbortController();
  const running = run({ command: `sleep 30 & echo $! > ${pidFile}; wait` }, ctx(controller.signal));
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
  const childPid = Number(readFileSync(pidFile, "utf8"));
  expect(isAlive(childPid)).toBe(true);

  controller.abort();
  const result = await running;
  expect(result.isError).toBe(true);
  expect(result.output).toBe("Stopped by the user and killed.");
  await waitFor(() => !isAlive(childPid));
  expect(isAlive(childPid)).toBe(false);
});

test("head -c 50000000 /dev/zero stays within the memory cap", async () => {
  const result = await run({ command: "head -c 50000000 /dev/zero" });
  const kept = 2 * 32 * 1024;
  expect(result.output).toContain(`[... ${50_000_000 - kept} bytes cut ...]`);
  if (result.display?.type !== "command") throw new Error("expected a command display");
  expect(result.display.stdout.length).toBeLessThan(kept + 100);
});

test("a background process holding the pipes doesn't block the result", async () => {
  const started = Date.now();
  const result = await run({ command: "sleep 3 & echo started" });
  expect(Date.now() - started).toBeLessThan(2500);
  expect(result.output).toContain("started");
});

test("parse refuses an empty command and a bad timeout", () => {
  expect(() => runCommandTool.parse({ command: "" })).toThrow(/command/);
  expect(() => runCommandTool.parse({ command: "ls", timeout_s: -1 })).toThrow(/timeout_s/);
  expect(runCommandTool.title({ command: "npm test\necho done" })).toBe("run npm test");
});

test("commands run sandboxed, with the thread's own TMPDIR", async () => {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-run-home-")));
  writeFileSync(join(fakeHome, "secret"), "HOME-SECRET");
  const savedHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const result = await run({ command: 'cat ~/secret; echo "tmp=$TMPDIR"' });
    expect(result.output).not.toContain("HOME-SECRET");
    expect(result.output).toContain(`tmp=${realpathSync(join(tmpdir(), `desk-${thread}`))}\n`);
  } finally {
    process.env.HOME = savedHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("a workspace that is the home folder is refused before anything runs", async () => {
  const result = await runTool([runCommandTool], { name: "run_command", input: { command: "true" } }, { ...ctx(), workspace: homedir() });
  expect(result).toEqual({ status: "error", output: `${homedir()} can't be a workspace: it is / or your home folder` });
});

test("network is an optional boolean", () => {
  expect(runCommandTool.parse({ command: "curl x", network: true })).toEqual({ command: "curl x", network: true });
  expect(() => runCommandTool.parse({ command: "ls", network: "yes" })).toThrow(/network/);
});
