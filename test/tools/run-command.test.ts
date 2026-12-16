import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCtx } from "../../src/types.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";

const ws = realpathSync(mkdtempSync(join(tmpdir(), "desk-run-")));
afterAll(() => rmSync(ws, { recursive: true, force: true }));

function ctx(signal = new AbortController().signal): ToolCtx {
  return { workspace: ws, thread: "t", signal, seen: new Map() };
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
  expect(result.display).toEqual({ type: "command", command: "echo hi; echo oops >&2; exit 3", exitCode: 3, stdout: "hi\n", stderr: "oops\n" });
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
