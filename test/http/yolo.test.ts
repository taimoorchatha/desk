// The owner's YOLO switch: what the picker may offer, turning a chat's YOLO
// on and off, and that nothing but these guarded routes turns it on.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../../src/config.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, sandboxStatus, threadTempDir } from "../../src/sandbox/index.ts";
import { appendEvent, threadEvents, threadMode } from "../../src/store/events.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { type Core, startDesk } from "./server.ts";

const checkout = resolve(import.meta.dir, "../..");
const saved = { home: config.home, dev: config.dev, unsandboxed: config.unsandboxed };
let desk: ReturnType<typeof startDesk>;
let thread: string;

async function start(replies?: (core: Core) => ReturnType<typeof createReplies>) {
  desk = startDesk({ replies });
  thread = await newThread(desk.deps.defaults.workspace);
}
// sandboxStatus counts every unsandboxed program still running in this test
// process, and YOLO stays refused until the last one ends (by:
// "still-running"). Tests here that switch config.unsandboxed on start
// checkpoint git through the routes, unsandboxed, and it can outlive its
// test on a loaded machine, so the next test would be refused at random.
// Each test ends by waiting for none to be left, and starts the same way in
// case an earlier file left one.
const WAIT_MS = 15000;
const isLeftOver = () => {
  const status = sandboxStatus();
  return "unsandboxed" in status && status.by === "still-running";
};
async function waitForUnsandboxedPrograms() {
  const deadline = Date.now() + WAIT_MS;
  while (isLeftOver() && Date.now() < deadline) await Bun.sleep(20);
}

beforeEach(async () => {
  await waitForUnsandboxedPrograms();
  // A fake home: the routes read the owner's permissions.json from there.
  Object.assign(config, { home: realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-route-"))), dev: false, unsandboxed: false });
  await start();
}, WAIT_MS + 5000);
// The switch goes back first: while it is on, sandboxStatus says "shell", not "still-running".
afterEach(async () => {
  desk.stop();
  Object.assign(config, saved);
  await waitForUnsandboxedPrograms();
}, WAIT_MS + 5000);

const newThread = async (workspace: string) => ((await (await desk.api("/api/threads", { workspace })).json()) as { id: string }).id;
const owner = (yolo: unknown) => writeFileSync(join(config.home, "permissions.json"), JSON.stringify({ rules: [], yolo }));
const setMode = (body: object, id = thread) => desk.api(`/api/threads/${id}/yolo`, body);
const answer = async (res: Response) => [res.status, res.status === 200 ? await res.json() : await res.text()];
const modeEvents = (id = thread) => threadEvents(desk.db, id).filter((event) => event.type === "perm.mode_changed").map((event) => event.data);

test("a missing thread is 404 and a bad body 400, and neither appends anything", async () => {
  expect((await setMode({ mode: "yolo" }, "nope")).status).toBe(404);
  expect((await desk.api("/api/threads/nope/yolo")).status).toBe(404);
  for (const body of [{ mode: "on" }, { mode: "yolo", pinned: "yes", from: "default" }, { mode: "yolo" }]) expect((await setMode(body)).status).toBe(400);
  expect(modeEvents()).toEqual([]);
});

test("the routes pass the guard: a browser that isn't signed in reads nothing and turns nothing on", async () => {
  const signedOut = startDesk({ signedIn: false });
  appendEvent(signedOut.db, "node-test", signedOut.deps.clock, { thread: "t1", type: "thread.created", data: { title: "T", model: "m", effort: "medium", system: "s", workspace: checkout } });
  const refused = await signedOut.api("/api/threads/t1/yolo", { mode: "yolo_network" });
  expect([refused.status, refused.headers.get("cache-control")]).toEqual([401, "no-store"]);
  for (const path of ["/api/yolo", "/api/threads/t1/yolo"]) expect((await signedOut.api(path)).status).toBe(401);
  expect(threadMode(signedOut.db, "t1").mode).toBe("default");
  signedOut.stop();
});

// Every file a ToolDef's code lives in. No tool, and nothing a peer's
// message reaches, names the event: only the owner's route writes it on.
test("no ToolDef, src/tools/ or src/peers/ file can write perm.mode_changed", () => {
  const src = join(checkout, "src");
  const inFolder = (folder: string) => readdirSync(join(src, folder), { recursive: true, encoding: "utf8" }).map((name) => join(folder, name));
  const files = [...inFolder("tools"), ...inFolder("peers"), "workspace/tool.ts"].filter((name) => name.endsWith(".ts"));
  expect(files).toContain("peers/tools.ts");
  const writers = files.filter((name) => readFileSync(join(src, name), "utf8").includes("perm.mode_changed"));
  expect(writers).toEqual([]);
});

// A chat under `parent`, and a branch of a chat, as the routes and start_chat write them.
function created(id: string, extra: object) {
  const data = { title: id, model: "fake", effort: "medium", system: "", workspace: desk.deps.defaults.workspace, ...extra };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "thread.created", data });
}

test("a chat a model started, and its branch, can't turn YOLO on; the owner's chat under it can", async () => {
  owner({});
  created("by-model", { parent: { thread, by: "model", depth: 1, budget: 1000 } });
  created("its-branch", { branch: { chat: "by-model", from: "by-model", after: null, through: "x", how: "after" } });
  created("by-owner", { parent: { thread: "by-model", by: "owner", depth: 2 } });
  const words = "A chat another chat's model started asks as usual; YOLO isn't available here. Turn YOLO on in a chat you started.";
  for (const id of ["by-model", "its-branch"]) {
    expect(await answer(await setMode({ mode: "yolo", from: "default" }, id))).toEqual([409, words]);
    expect(await (await desk.api(`/api/threads/${id}/yolo`)).json()).toEqual({ reason: words });
    // Turning off never fails.
    expect((await setMode({ mode: "default" }, id)).status).toBe(200);
    expect(modeEvents(id)).toEqual([]);
  }
  const ownersReason = ((await (await desk.api("/api/threads/by-owner/yolo")).json()) as { reason?: string }).reason;
  expect(ownersReason).not.toBe(words);
  expect(await (await setMode({ mode: "yolo", from: "default" }, "by-owner")).text()).not.toBe(words);
});

test.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("a chat on an agent turns YOLO on with a cap in turns, since the agent reports no tokens", async () => {
  owner({});
  created("on-kiro", { model: "kiro", provider: "kiro", tools: [] });
  expect(await answer(await setMode({ mode: "yolo", from: "default" }, "on-kiro"))).toEqual([200, { mode: "yolo", pinned: false, changed: true }]);
  expect(modeEvents("on-kiro")).toEqual([{ mode: "yolo", by: "owner", capTurns: 200 }]);
  expect(threadMode(desk.db, "on-kiro")).toEqual({ mode: "yolo", pinned: false, cap: 200, spent: 0, unit: "turns" });
});

describe.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("with a sandbox", () => {
  test("a program started unsandboxed and still running refuses YOLO until the wait sees it end", async () => {
    owner({});
    config.unsandboxed = true;
    const workspace = desk.deps.defaults.workspace;
    sandboxedSpawn(["/bin/sh", "-c", "sleep 0.2"], defaultPolicy(workspace, threadTempDir(thread), false), { cwd: workspace, env: {} });
    config.unsandboxed = false;
    expect(sandboxStatus()).toEqual({ unsandboxed: true, by: "still-running" });
    expect(await (await desk.api("/api/yolo")).json()).toMatchObject({ available: false, reason: "YOLO needs the sandbox" });
    await waitForUnsandboxedPrograms();
    expect(isLeftOver()).toBe(false);
    expect(await (await desk.api("/api/yolo")).json()).toMatchObject({ available: true });
  });

  test("with yolo.newChats, a chat the owner starts begins in YOLO + network, pinned; without it, as usual", async () => {
    owner({ newChats: true, capTokens: 40000 });
    const started = await newThread(desk.deps.defaults.workspace);
    expect(modeEvents(started)).toEqual([{ mode: "yolo_network", by: "owner", pinned: true, capTokens: 40000 }]);
    owner({ newChats: true, network: false });
    expect(modeEvents(await newThread(desk.deps.defaults.workspace))).toEqual([]);
    owner({});
    expect(modeEvents(await newThread(desk.deps.defaults.workspace))).toEqual([]);
  });

  test("with yolo.newChats, a new chat in desk's own source in dev mode, or unsandboxed, starts as usual", async () => {
    owner({ newChats: true });
    config.dev = true;
    expect(modeEvents(await newThread(join(checkout, "src")))).toEqual([]);
    config.dev = false;
    config.unsandboxed = true;
    expect(modeEvents(await newThread(desk.deps.defaults.workspace))).toEqual([]);
  });

  test("on, then off, each with changed; asking for what is set appends nothing; the cap comes from the setting", async () => {
    owner({ capTokens: 30000 });
    const published: unknown[] = [];
    desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.data));
    expect(await answer(await setMode({ mode: "yolo", from: "default" }))).toEqual([200, { mode: "yolo", pinned: false, changed: true }]);
    expect(await answer(await setMode({ mode: "yolo", from: "yolo" }))).toEqual([200, { mode: "yolo", pinned: false, changed: false }]);
    // Switching modes or pinning stays in the session: no new cap.
    owner({ capTokens: 50000 });
    expect(await answer(await setMode({ mode: "yolo_network", pinned: true, from: "yolo" }))).toEqual([200, { mode: "yolo_network", pinned: true, changed: true }]);
    expect(await answer(await setMode({ mode: "yolo_network", from: "yolo_network" }))).toEqual([200, { mode: "yolo_network", pinned: true, changed: false }]);
    expect(threadMode(desk.db, thread)).toMatchObject({ mode: "yolo_network", pinned: true, cap: 30000 });
    expect(await answer(await setMode({ mode: "default" }))).toEqual([200, { mode: "default", pinned: false, changed: true }]);
    expect(await answer(await setMode({ mode: "default" }))).toEqual([200, { mode: "default", pinned: false, changed: false }]);
    expect(await answer(await setMode({ mode: "yolo", from: "default" }))).toEqual([200, { mode: "yolo", pinned: false, changed: true }]);
    const written = [{ mode: "yolo", by: "owner", capTokens: 30000 }, { mode: "yolo_network", by: "owner", pinned: true }, { mode: "default", by: "owner" }, { mode: "yolo", by: "owner", capTokens: 50000 }];
    expect(modeEvents()).toEqual(written);
    expect(published).toEqual(written);
  });

  test("GET /api/yolo says what the picker may offer, and why not", async () => {
    owner({ network: false, riskCheck: false });
    const offered = { available: true, network: false, capTokens: 2_000_000, capTurns: 200, offAfterClosedMinutes: 10, riskCheck: false };
    expect(await (await desk.api("/api/yolo")).json()).toEqual(offered);
    owner({ available: false });
    expect(await (await desk.api("/api/yolo")).json()).toMatchObject({ available: false, reason: "turned off in permissions.json" });
    owner({});
    config.unsandboxed = true;
    expect(await (await desk.api("/api/yolo")).json()).toMatchObject({ available: false, reason: "YOLO needs the sandbox" });
    writeFileSync(join(config.home, "permissions.json"), "{");
    expect(await (await desk.api("/api/yolo")).json()).toMatchObject({ available: false, reason: expect.stringContaining("Fix permissions.json first") });
  });

  test("every refusal to turn on is 409 with its reason and appends nothing; turning off never fails", async () => {
    const refused = async (body: object, id = thread) => answer(await setMode(body, id));
    owner({ available: false });
    expect(await refused({ mode: "yolo", from: "default" })).toEqual([409, "turned off in permissions.json"]);
    owner({ network: false });
    expect(await refused({ mode: "yolo_network", from: "default" })).toEqual([409, "YOLO + network is turned off in permissions.json"]);
    expect((await setMode({ mode: "yolo", from: "default" })).status).toBe(200);
    appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "old", type: "thread.created", data: { title: "T", model: "m", effort: "medium", system: "s" } });
    expect(await refused({ mode: "yolo", from: "default" }, "old")).toEqual([409, "This thread was made before desk had workspaces. Start a new thread."]);
    const inCheckout = await newThread(join(checkout, "src"));
    expect(await answer(await desk.api(`/api/threads/${inCheckout}/yolo`))).toEqual([200, {}]);
    config.dev = true;
    const devProblem = "YOLO isn't offered in desk's own source while dev mode restarts on edits";
    expect(await answer(await desk.api(`/api/threads/${inCheckout}/yolo`))).toEqual([200, { reason: devProblem }]);
    expect(await refused({ mode: "yolo", from: "default" }, inCheckout)).toEqual([409, devProblem]);
    config.unsandboxed = true;
    expect(await refused({ mode: "yolo_network", from: "yolo" })).toEqual([409, "YOLO needs the sandbox"]);
    writeFileSync(join(config.home, "permissions.json"), "{");
    expect(await refused({ mode: "yolo_network", from: "yolo" })).toEqual([409, expect.stringContaining("Fix permissions.json first")]);
    expect([modeEvents().length, modeEvents("old"), modeEvents(inCheckout)]).toEqual([1, [], []]);
    // Unsandboxed, with a broken file, YOLO still turns off.
    expect(await answer(await setMode({ mode: "default" }))).toEqual([200, { mode: "default", pinned: false, changed: true }]);
  });

  test("yolo.inDevCheckout lifts the dev-checkout refusal, and the badge's route says the chat is in desk's own source", async () => {
    const inCheckout = await newThread(join(checkout, "src"));
    const folder = async () => (await (await desk.api(`/api/threads/${inCheckout}/yolo`)).json()) as object;
    config.dev = true;
    expect(await folder()).toEqual({ reason: expect.stringContaining("desk's own source") });
    owner({ inDevCheckout: true });
    expect(await folder()).toEqual({ inOwnSource: true });
    expect(await answer(await setMode({ mode: "yolo", from: "default" }, inCheckout))).toMatchObject([200, { changed: true }]);
    // A file desk can't read allows nothing.
    writeFileSync(join(config.home, "permissions.json"), "{");
    expect(await folder()).toEqual({ reason: expect.stringContaining("desk's own source") });
  });

  test("a page that missed desk turning YOLO off can't turn it back on: 409, and nothing appended", async () => {
    expect((await setMode({ mode: "yolo_network", pinned: true, from: "default" })).status).toBe(200);
    appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type: "perm.mode_changed", data: { mode: "default", by: "cap" } });
    expect(await answer(await setMode({ mode: "yolo", pinned: false, from: "yolo_network" }))).toEqual([409, "YOLO changed in this chat meanwhile; check it and try again."]);
    expect(await answer(await setMode({ mode: "yolo", from: "default" }))).toMatchObject([200, { changed: true }]);
    expect(modeEvents()).toMatchObject([{ by: "owner" }, { by: "cap" }, { by: "owner" }]);
  });

  test("it works while a reply runs, and the reply's next call sees the change", async () => {
    desk.stop();
    // The owner's ask rule on read_file, which YOLO sets aside.
    const read = { text: "", toolCalls: [{ name: "read_file", input: { path: "a.txt" } }] };
    const turns = [read, read];
    const llm = createFakeLlm(() => turns.shift() ?? { text: "done" });
    const ownerRules = () => [{ tool: "read_file", effect: "ask" as const }];
    await start(({ db, bus, clock }) => createReplies({ db, node: "node-test", clock, llm, bus, maxTokens: 1000, ownerRules }));
    writeFileSync(join(desk.deps.defaults.workspace, "a.txt"), "hi\n");
    const asked = () => threadEvents(desk.db, thread).filter((event) => event.type === "perm.asked");
    await desk.api(`/api/threads/${thread}/messages`, { text: "read it twice", clientId: "c1" });
    while (asked().length === 0) await Bun.sleep(2);
    expect(desk.deps.replies.isRunning(thread)).toBe(true);
    expect((await setMode({ mode: "yolo", from: "default" })).status).toBe(200);
    desk.deps.replies.answer(thread, (asked()[0]!.data as { askId: string }).askId, "allow_once");
    while (desk.deps.replies.isRunning(thread)) await Bun.sleep(2);
    expect(asked()).toHaveLength(1);
    const ended = threadEvents(desk.db, thread).filter((event) => event.type === "tool.ended");
    expect(ended.map((event) => (event.data as { status: string }).status)).toEqual(["completed", "completed"]);
  });
});
