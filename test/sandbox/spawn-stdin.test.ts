import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "./required.ts";

// An ACP agent takes its requests on stdin (docs/spec/acp.md, ACB). A piped
// stdin must give desk a channel to the child and nothing more: the child is
// as confined as one whose stdin is ignored.
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-stdin-")));
const home = join(base, "home");
const ws = join(home, "ws");
const outside = join(home, "outside.txt");
const savedHome = process.env.HOME;
let tmp = "";
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

beforeAll(() => {
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(home, ".ssh", "id_ed25519"), "SSH-SECRET");
  process.env.HOME = home;
  tmp = threadTempDir(`t-stdin-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function spawnShell(stdin?: "pipe"): ChildProcess {
  const policy = defaultPolicy(ws, tmp, false);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  return sandboxedSpawn(["/bin/sh", "-s"], policy, { cwd: ws, env, stdin });
}

function outputOf(child: ChildProcess): Promise<{ code: number | null; output: string }> {
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

describe.skipIf(noSandbox)("a sandboxed process with stdin piped", () => {
  test("stdin is ignored unless asked for", async () => {
    const child = spawnShell();
    expect(child.stdin).toBeNull();
    await outputOf(child);
  });

  // child.stdin is null for "inherit" too, which would hand the child desk's
  // own stdin, so ask the child itself. Not spawnShell: `sh -s` reads stdin.
  test("by default the child's stdin is /dev/null, not desk's", async () => {
    const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
    const check = "[ /dev/stdin -ef /dev/null ] && echo devnull || echo other";
    const child = sandboxedSpawn(["/bin/sh", "-c", check], defaultPolicy(ws, tmp, false), { cwd: ws, env });
    expect(await outputOf(child)).toEqual({ code: 0, output: "devnull\n" });
  });

  test("what desk writes on stdin reaches the child", async () => {
    const child = spawnShell("pipe");
    const done = outputOf(child);
    child.stdin!.end("echo hello from stdin\n");
    expect(await done).toEqual({ code: 0, output: "hello from stdin\n" });
  });

  test("a script sent on stdin can't read home's secrets", async () => {
    const child = spawnShell("pipe");
    const done = outputOf(child);
    child.stdin!.end(`cat ${join(home, ".ssh", "id_ed25519")}\n`);
    const run = await done;
    expect(run.code).not.toBe(0);
    expect(run.output).not.toContain("SSH-SECRET");
  });

  test("a script sent on stdin can't write outside the workspace", async () => {
    const child = spawnShell("pipe");
    const done = outputOf(child);
    child.stdin!.end(`echo escaped > ${outside}\necho inside > ${join(ws, "inside.txt")}\n`);
    await done;
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(ws, "inside.txt"))).toBe(true);
  });
});
