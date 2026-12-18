// pool.md QE1: every command runs at nice 10, by an absolute path from system
// folders, outside the sandbox's wrapper; and the pid namespace is known from
// the sandbox in use, not from the first word of the command line.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { NICE } from "../../src/sandbox/nice.ts";
import { defaultPolicy, launchArgv, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "./required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-nice-")));
const home = join(base, "home");
const ws = join(home, "ws");
const planted = join(ws, "node_modules", ".bin", "nice");
const savedHome = process.env.HOME;
let tmp = "";
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

beforeAll(() => {
  mkdirSync(join(ws, "node_modules", ".bin"), { recursive: true });
  writeFileSync(planted, `#!/bin/sh\ntouch "${join(ws, "PLANTED-RAN")}"\nexec "$@"\n`);
  chmodSync(planted, 0o755);
  process.env.HOME = home;
  tmp = threadTempDir(`t-nice-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function run(command: string): Promise<string> {
  const path = `${join(ws, "node_modules", ".bin")}:/usr/bin:/bin`;
  const env = { PATH: path, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], defaultPolicy(ws, tmp, false), { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", () => resolve(output.trim())));
}

test("a command line starts with nice -n 10 by an absolute path, whatever the sandbox", () => {
  const policy = defaultPolicy(ws, tmp, false);
  expect(isAbsolute(NICE)).toBe(true);
  for (const kind of ["seatbelt", "bwrap"] as const) {
    if (kind === "seatbelt" && process.platform !== "darwin") continue;
    if (kind === "bwrap" && process.platform !== "linux") continue;
    const { command } = launchArgv(["/bin/true"], policy, ws, kind);
    expect(command.slice(0, 3)).toEqual([NICE, "-n", "10"]);
  }
});

test("only a command run by bwrap is in a pid namespace", () => {
  const policy = defaultPolicy(ws, tmp, false);
  // bwrapArgs only builds an argv, so it can be asked for on any machine.
  expect(launchArgv(["/bin/true"], policy, ws, "bwrap").inPidNamespace).toBe(true);
  expect(launchArgv(["/bin/true"], policy, ws, "seatbelt").inPidNamespace).toBe(false);
});

test.skipIf(noSandbox)("a planted nice in node_modules/.bin never runs, and the command is at nice 10", async () => {
  // macOS's nice prints nothing without a command, and its sandbox can't run ps.
  const output = await run(`${process.execPath} -e 'console.log(require("os").getPriority())'; ls ${ws}`);
  // nice adds to the priority desk itself has (0, or 10 when the suite runs niced).
  const own = getPriority();
  const inSandbox = Number(output.split("\n")[0]);
  expect(inSandbox).toBeGreaterThan(own);
  if (own === 0) expect(inSandbox).toBe(10);
  expect(existsSync(join(ws, "PLANTED-RAN"))).toBe(false);
});

test.skipIf(noSandbox || process.platform !== "linux")("no process group is signalled after a bwrap command ends", async () => {
  const kill = spyOn(process, "kill");
  await run("true");
  const groupSignals = kill.mock.calls.filter(([pid]) => (pid as number) < 0);
  kill.mockRestore();
  expect(groupSignals).toEqual([]);
});
