// How `desk` starts up: what it refuses, and the order it does things in.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardMigrations } from "../src/http/guard.ts";
import { createClock } from "../src/node/clock.ts";
import { migrate, openDb } from "../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../src/store/events.ts";
import { freePort, runDesk, signIn, startDesk, tempHome } from "./cli/run.ts";

const mainPath = join(import.meta.dir, "../src/main.ts");
const { base, env } = tempHome();
afterAll(() => rmSync(base, { recursive: true, force: true }));

// A desk that should refuse to start but serves instead is killed after a
// while, so the test fails rather than hangs.
function startBriefly(args: string[], env: Record<string, string>) {
  const run = Bun.spawnSync([process.execPath, "--no-env-file", mainPath, ...args], { env, timeout: 8000 });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

test("a second desk on the same data refuses to start, even on another port", async () => {
  const port = freePort();
  const { proc } = await startDesk(["--port", String(port)], env);
  try {
    const second = startBriefly(["--port", String(freePort())], env);
    expect(second.code).toBe(1);
    expect(second.stderr).toBe(`desk: desk is already running with its data in ${env.DESK_HOME}; run \`desk link\` to sign in to it\n`);
    expect(runDesk(["link"], env).stdout).toStartWith(`http://127.0.0.1:${port}/setup?code=`);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

// What a desk killed mid-reply leaves: an execution that never ended.
function homeWithCutReply(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = openDb(join(home, "desk.db"));
  migrate(db, [...coreMigrations, ...guardMigrations], join(home, "desk.db.backup"));
  const clock = createClock(Date.now);
  const thread = { title: "t", model: "claude-opus-5-5", effort: "medium", system: "s" };
  appendEvent(db, "n1", clock, { thread: "t1", type: "thread.created", data: thread });
  appendEvent(db, "n1", clock, { thread: "t1", type: "msg.user", data: { text: "hi", clientId: "c1" } });
  appendEvent(db, "n1", clock, { thread: "t1", type: "execution.started", data: { executionId: "x1" } });
  db.close();
}

test("a desk whose port is taken exits before it touches a reply", async () => {
  const port = freePort();
  const { proc } = await startDesk(["--port", String(port)], env);
  const otherHome = join(base, "cut");
  homeWithCutReply(otherHome);
  try {
    const second = startBriefly(["--port", String(port)], { ...env, DESK_HOME: otherHome });
    expect(second.stderr).toBe(`desk: port ${port} is in use; pick another with --port\n`);
    const db = openDb(join(otherHome, "desk.db"));
    const types = threadEvents(db, "t1").map((event) => event.type);
    db.close();
    expect(types).toEqual(["thread.created", "msg.user", "execution.started"]);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("a data folder others can read is made private at start-up", async () => {
  const home = join(base, "open");
  mkdirSync(home);
  chmodSync(home, 0o755);
  const { proc } = await startDesk(["--port", String(freePort())], { ...env, DESK_HOME: home });
  proc.kill();
  await proc.exited;
  expect(statSync(home).mode & 0o777).toBe(0o700);
}, 20_000);

test("the port answers while the model check waits, and says desk is starting", async () => {
  // A model API that never answers keeps the check waiting for its timeout.
  const silentApi = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  const port = freePort();
  const { DESK_LLM, ...realModel } = env;
  const slowEnv = { ...realModel, DESK_HOME: join(base, "slow"), ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${silentApi.port}` };
  const proc = Bun.spawn([process.execPath, "--no-env-file", mainPath, "--port", String(port)], { env: slowEnv, stdout: "ignore" });
  try {
    let answer: Response | null = null;
    while (answer === null && proc.exitCode === null) {
      answer = await fetch(`http://127.0.0.1:${port}/setup?code=x`, { redirect: "manual" }).catch(() => null);
      await Bun.sleep(20);
    }
    expect(answer?.status).toBe(503);
    expect(await answer?.text()).toBe("desk is starting; try again in a moment");
  } finally {
    proc.kill();
    await proc.exited;
    silentApi.stop(true);
  }
}, 20_000);

test("a second desk on the same data refuses to start while the first waits on its model check", async () => {
  const silentApi = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  const port = freePort();
  const { DESK_LLM, ...realModel } = env;
  const slowEnv = { ...realModel, DESK_HOME: join(base, "slow-twin"), ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${silentApi.port}` };
  const first = Bun.spawn([process.execPath, "--no-env-file", mainPath, "--port", String(port)], { env: slowEnv, stdout: "ignore" });
  try {
    let answer: Response | null = null;
    while (answer === null && first.exitCode === null) {
      answer = await fetch(`http://127.0.0.1:${port}/setup?code=x`, { redirect: "manual" }).catch(() => null);
      await Bun.sleep(20);
    }
    expect(answer?.status).toBe(503);
    const twinEnv = { ...env, DESK_HOME: slowEnv.DESK_HOME };
    const second = startBriefly(["--port", String(freePort())], twinEnv);
    expect(second.code).toBe(1);
    expect(second.stderr).toBe(`desk: desk is already running with its data in ${slowEnv.DESK_HOME}; run \`desk link\` to sign in to it\n`);
    expect(runDesk(["link"], twinEnv).stdout).toStartWith(`http://127.0.0.1:${port}/setup?code=`);
  } finally {
    first.kill();
    await first.exited;
    silentApi.stop(true);
  }
}, 20_000);

test("a workspace desk can't use stops start-up with one plain line", () => {
  const home = join(base, "ws-check");
  const args = ["--port", String(freePort())];
  const insideHome = startBriefly(args, { ...env, DESK_HOME: home, DESK_WORKSPACE: join(home, "ws") });
  expect(insideHome.code).toBe(1);
  expect(insideHome.stderr).toBe(`desk: ${join(home, "ws")} can't be a workspace: it overlaps ${home}, which desk keeps hidden; pick another with --workspace\n`);

  const file = join(base, "a-file");
  writeFileSync(file, "");
  const underFile = startBriefly(args, { ...env, DESK_HOME: home, DESK_WORKSPACE: join(file, "ws") });
  expect(underFile.code).toBe(1);
  expect(underFile.stderr).toStartWith(`desk: can't make the workspace ${join(file, "ws")}: `);
  expect(underFile.stderr.split("\n")).toHaveLength(2);
}, 20_000);

test("a data folder desk can't open stops start-up with one plain line", () => {
  const args = ["--port", String(freePort())];
  const file = join(base, "not-a-folder");
  writeFileSync(file, "");
  const homeIsFile = startBriefly(args, { ...env, DESK_HOME: file });
  expect(homeIsFile.code).toBe(1);
  expect(homeIsFile.stderr).toStartWith(`desk: can't open its data in ${file}: `);
  expect(homeIsFile.stderr.split("\n")).toHaveLength(2);

  const home = join(base, "garbled");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, "desk.db"), "this is not a database, just text that fills a page ".repeat(100));
  const garbled = startBriefly(args, { ...env, DESK_HOME: home });
  expect(garbled.code).toBe(1);
  expect(garbled.stderr).toStartWith(`desk: can't open its data in ${home}: `);
  expect(garbled.stderr.split("\n")).toHaveLength(2);
}, 20_000);

test("/api/status is never cached, sniffed or framed, refusals included", async () => {
  const port = freePort();
  const { proc, setupUrl } = await startDesk(["--port", String(port)], { ...env, DESK_HOME: join(base, "headers") });
  try {
    const cookie = await signIn(setupUrl);
    const status = `http://127.0.0.1:${port}/api/status`;
    const answers = [await fetch(status, { headers: { cookie } }), await fetch(status)];
    expect(answers.map((answer) => answer.status)).toEqual([200, 401]);
    for (const answer of answers) {
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("x-frame-options")).toBe("DENY");
    }
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);
