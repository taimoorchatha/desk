import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, leash } from "./cli/run.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-leash-")));
const mainPath = join(import.meta.dir, "../src/main.ts");
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  rmSync(base, { recursive: true, force: true });
});

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function untilGone(pid: number, seconds: number) {
  for (let waited = 0; waited < seconds * 1000 && isAlive(pid); waited += 50) await Bun.sleep(50);
  return !isAlive(pid);
}

async function until(condition: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 600 && !(await condition()); tries++) await Bun.sleep(50);
  if (!(await condition())) throw new Error("timed out");
}

// A stand-in for a test runner: it starts the leashed processes and prints their pids.
const RUNNER = (hungChild: string, deskEnv: string) => `
const hung = Bun.spawn(["bun", "--no-env-file", ${JSON.stringify(hungChild)}], { stdout: "ignore" });
const desk = Bun.spawn(["bun", "--no-env-file", "--preload", ${JSON.stringify(leash)}, ${JSON.stringify(mainPath)}], { env: ${deskEnv}, stdout: "ignore" });
console.log(JSON.stringify({ hung: hung.pid, desk: desk.pid }));
setInterval(() => {}, 1000);
`;

test("when a test runner is killed mid-test, its hung desk and its real desk both exit within seconds", async () => {
  const home = join(base, "home");
  mkdirSync(join(home, "workspace"), { recursive: true });
  const hungChild = join(base, "hung.ts");
  // The same shape as dev-loop's hung desk: it ignores SIGTERM and spins.
  const hungReady = join(base, "hung-ready");
  writeFileSync(hungChild, `import ${JSON.stringify(leash)};\nimport { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});\nwriteFileSync(${JSON.stringify(hungReady)}, "");\nwhile (true) {}\n`);
  const port = freePort();
  const deskEnv = JSON.stringify({ PATH: process.env.PATH, HOME: home, DESK_HOME: join(home, ".desk"), DESK_WORKSPACE: join(home, "workspace"), DESK_LLM: "fake", DESK_NO_OPEN: "1", DESK_PORT: String(port) });
  const runner = Bun.spawn(["bun", "--no-env-file", "-e", RUNNER(hungChild, deskEnv)], { stdout: "pipe", stderr: "inherit" });
  pids.push(runner.pid);
  const reader = runner.stdout.getReader();
  const started = JSON.parse(new TextDecoder().decode((await reader.read()).value)) as { hung: number; desk: number };
  pids.push(started.hung, started.desk);
  // A loaded machine can start a process late, and one that starts after its parent died has nothing to watch.
  await until(() => existsSync(hungReady));
  await until(async () => (await fetch(`http://127.0.0.1:${port}/api/status`).catch(() => null)) !== null);

  runner.kill("SIGKILL");
  await runner.exited;

  expect(await untilGone(started.hung, 5)).toBe(true);
  expect(await untilGone(started.desk, 5)).toBe(true);
}, 20_000);

test("a process that starts after its runner died is already orphaned, and ends as soon as it loads", async () => {
  mkdirSync(base, { recursive: true });
  const lateChild = join(base, "late.ts");
  // Sleeps first, so the runner is certainly dead when the leash loads.
  writeFileSync(lateChild, `await Bun.sleep(1500);\nawait import(${JSON.stringify(leash)});\nsetInterval(() => {}, 1000);\n`);
  const runnerCode = `const child = Bun.spawn(["bun", "--no-env-file", ${JSON.stringify(lateChild)}], { stdout: "ignore" });\nconsole.log(child.pid);\nsetInterval(() => {}, 1000);\n`;
  const runner = Bun.spawn(["bun", "--no-env-file", "-e", runnerCode], { stdout: "pipe", stderr: "inherit" });
  pids.push(runner.pid);
  const reader = runner.stdout.getReader();
  const childPid = Number(new TextDecoder().decode((await reader.read()).value));
  pids.push(childPid);

  runner.kill("SIGKILL");
  await runner.exited;

  // A SIGKILLed process can take seconds to leave on a loaded machine; one never leashed never leaves.
  expect(await untilGone(childPid, 15)).toBe(true);
}, 30_000);
