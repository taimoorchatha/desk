// How `desk` starts up: what it refuses, and the order it does things in.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { askerName } from "../src/http/client-process.ts";
import { guardMigrations } from "../src/http/guard.ts";
import { linkSocketPath, requestPeerCheck } from "../src/http/link.ts";
import { createClock } from "../src/node/clock.ts";
import { migrate, openDb } from "../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../src/store/events.ts";
import { freePort, leash, runDesk, signIn, startDesk, tempHome } from "./cli/run.ts";
import { sendRequestLine } from "./http/server.ts";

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
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, mainPath, "--port", String(port)], { env: slowEnv, stdout: "ignore" });
  try {
    let answer: Response | null = null;
    while (answer === null && proc.exitCode === null) {
      answer = await fetch(`http://127.0.0.1:${port}/setup?code=x`, { redirect: "manual" }).catch(() => null);
      await Bun.sleep(20);
    }
    expect(answer?.status).toBe(503);
    expect(await answer?.text()).toBe("desk is starting; try again in a moment");
    // Only a sign-in link is told to wait with no session. `desk doctor`
    // knows a desk by this 401, so a starting desk gives it too.
    const status = await fetch(`http://127.0.0.1:${port}/api/status`);
    expect([status.status, await status.text()]).toEqual([401, "Unauthorized"]);
  } finally {
    proc.kill();
    await proc.exited;
    silentApi.stop(true);
  }
}, 20_000);

test("the drain signal doesn't kill a desk that is still waiting on its model check", async () => {
  const silentApi = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  const port = freePort();
  const { DESK_LLM, ...realModel } = env;
  const slowEnv = { ...realModel, DESK_HOME: join(base, "slow-signal"), ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${silentApi.port}` };
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, mainPath, "--port", String(port)], { env: slowEnv, stdout: "ignore" });
  const starting = () => fetch(`http://127.0.0.1:${port}/setup?code=x`).then((answer) => answer.status === 503, () => false);
  try {
    while (!(await starting()) && proc.exitCode === null) await Bun.sleep(20);
    proc.kill("SIGUSR2");
    await Bun.sleep(300);
    // Its default action would have ended desk, as it would mid-reply.
    expect(proc.exitCode).toBeNull();
    expect(proc.signalCode).toBeNull();
    expect(await starting()).toBe(true);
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
  const first = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, mainPath, "--port", String(port)], { env: slowEnv, stdout: "ignore" });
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
    const browser = await signIn(setupUrl);
    const status = `http://127.0.0.1:${port}/api/status`;
    const answers = [await fetch(status, { headers: browser }), await fetch(status)];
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

// desk, run by a script that then opens desk's own link with curl: the one way
// a test gets "a program desk itself started". With DESK_TEST_BLIND the script
// first blocks the connection the peer check's self-test makes, as another
// tool's sandbox around desk would.
const DESK_AND_CHILD = `
import { readFileSync } from "node:fs";
if (process.env.DESK_TEST_BLIND === "1") Bun.connect = () => Promise.reject(new Error("blocked"));
await import(${JSON.stringify(mainPath)});
const code = readFileSync(process.env.DESK_HOME + "/setup-code", "utf8");
const link = "http://127.0.0.1:" + process.env.DESK_PORT + "/setup?code=" + code;
const curl = Bun.spawn(["/usr/bin/curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", link], { stdout: "pipe" });
console.log("child got " + (await new Response(curl.stdout).text()));
`;

async function startDeskAndChild(name: string, extra: Record<string, string> = {}) {
  const script = join(base, `${name}.ts`);
  writeFileSync(script, DESK_AND_CHILD);
  const port = freePort();
  const errors = join(base, `${name}.err`);
  const deskEnv = { ...env, DESK_HOME: join(base, name), DESK_PORT: String(port), ...extra };
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, script], { env: deskEnv, stdout: "pipe", stderr: Bun.file(errors) });
  let printed = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    printed += decoder.decode(chunk);
    const childStatus = printed.match(/child got (\d+)/)?.[1];
    if (childStatus) return { proc, port, childStatus, setupUrl: printed.match(/open (http:\S+)/)![1]!, warned: () => readFileSync(errors, "utf8") };
  }
  throw new Error(`desk exited before its child opened the link: ${printed}${readFileSync(errors, "utf8")}`);
}

// A POST from desk's own page, with no cookie: a signed-out browser.
function signedOutPost(port: number, path: string, body: unknown, headers: Record<string, string> = {}) {
  const own = { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" };
  return fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { ...own, ...headers }, body: JSON.stringify(body) });
}

const canLookUp = process.platform === "darwin" || process.platform === "linux";

test.skipIf(!canLookUp)("a link opened by a program desk itself started is refused, and still signs the owner in", async () => {
  const { proc, port, childStatus, setupUrl, warned } = await startDeskAndChild("child");
  try {
    expect(warned()).toBe("");
    expect(childStatus).toBe("403");
    expect(await requestPeerCheck(linkSocketPath(join(base, "child")))).toBe(true);
    // This test started desk, so it isn't desk's child: it plays the owner's browser.
    const signedIn = await signIn(setupUrl);
    const sessions = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: signedIn });
    expect((await (await fetch(`http://127.0.0.1:${port}/api/status`, { headers: signedIn })).json()).peerCheck).toBe("on");
    const rails = (await (await fetch(`http://127.0.0.1:${port}/api/guard-rails`, { headers: signedIn })).json()).rails;
    expect(rails.some((rail: { id: string }) => rail.id === "peer-check-off")).toBe(false);
    // The name comes from the kernel, which proves the check ran and passed.
    expect(await sessions.json()).toMatchObject([{ browser: askerName(realpathSync(process.execPath)), method: "link", current: true }]);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

// Never POST /api/signin to a desk whose check works: this test process would
// pass it, and desk would open its window on the screen of whoever runs the tests.
test("the sign-in routes answer a signed-out page on a real desk, but not at localhost, not a GET, and not a path that only reads as theirs", async () => {
  const port = freePort();
  const { proc } = await startDesk(["--port", String(port)], { ...env, DESK_HOME: join(base, "signin-routes") });
  try {
    const unknown = { id: "0".repeat(64) };
    const state = await signedOutPost(port, "/api/signin/state", unknown);
    expect([state.status, await state.json()]).toEqual([200, { state: "gone" }]);
    const cancel = await signedOutPost(port, "/api/signin/cancel", unknown);
    expect([cancel.status, await cancel.json()]).toEqual([200, { ok: true }]);

    for (const path of ["/api/signin", "/api/signin/state", "/api/signin/cancel"]) {
      expect((await fetch(`http://127.0.0.1:${port}${path}`)).status).toBe(401);
      expect((await signedOutPost(port, path, unknown, { host: `localhost:${port}` })).status).toBe(421);
      expect((await signedOutPost(port, path, unknown, { origin: `http://localhost:${port}` })).status).toBe(403);
    }
    expect((await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { host: `localhost:${port}` } })).status).toBe(421);

    // Bun routes these to the machines routes, with a req.url that reads as
    // /api/signin and /setup. The first once added a machine with no session.
    const up = "\\..";
    const added = await sendRequestLine(`127.0.0.1:${port}`, "POST", `/api/machines/m/x${up}${up}${up}\\signin`);
    const listed = await sendRequestLine(`127.0.0.1:${port}`, "GET", `/api/machines/m/x${up}${up}${up}${up}\\setup`);
    expect([added, listed]).toEqual(["HTTP/1.1 401 Unauthorized", "HTTP/1.1 401 Unauthorized"]);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("where the peer check can't see desk's own connection, desk says so, opens no window, and a link still signs in", async () => {
  const { proc, port, childStatus, warned } = await startDeskAndChild("blind", { DESK_TEST_BLIND: "1" });
  try {
    expect(warned()).toContain(`desk: desk couldn't connect to its own port (${port}), so the sign-in check can't run.`);
    expect(warned()).toContain("So desk shows no sign-in window here, doesn't check which program opens a sign-in link, and doesn't open its link in a browser itself. `desk link` works as before.\n");
    // As before the check existed: the owner is never locked out, so not even desk's own child is refused.
    expect(childStatus).toBe("302");
    // What `bun run dev` asks before it opens its own tab.
    expect(await requestPeerCheck(linkSocketPath(join(base, "blind")))).toBe(false);
    const start = await signedOutPost(port, "/api/signin", {});
    expect([start.status, await start.json()]).toEqual([200, { window: false, machine: hostname(), reason: "no-peer-check" }]);
    // Settings and the status say the check is off, so nobody reads "Who counts as you" as the whole story.
    // The child used up the printed link, so the owner asks for another.
    const signedIn = await signIn(runDesk(["link"], { ...env, DESK_HOME: join(base, "blind") }).stdout.trim());
    expect((await (await fetch(`http://127.0.0.1:${port}/api/status`, { headers: signedIn })).json()).peerCheck).toBe("off");
    const rails = (await (await fetch(`http://127.0.0.1:${port}/api/guard-rails`, { headers: signedIn })).json()).rails;
    expect(rails.find((rail: { id: string }) => rail.id === "peer-check-off")).toMatchObject({ title: "Sign-in program check", state: "loosened" });
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);
