import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { installed } from "../../src/browser/install.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { EventData, StoredEvent, ThreadSummary } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  desk = startDesk();
});

afterEach(() => {
  desk.stop();
});

async function newThread(body: unknown = {}): Promise<string> {
  const res = await desk.api("/api/threads", body);
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

function postMessage(thread: string, body: unknown): Promise<Response> {
  return desk.api(`/api/threads/${thread}/messages`, body);
}

test("an API call without the session cookie is refused", async () => {
  const res = await fetch(`http://${desk.host}/api/threads`, { headers: { host: desk.host } });
  expect(res.status).toBe(401);
});

test("/setup redeems the code once, sets the cookie and redirects home with the page's token in the fragment", async () => {
  const fresh = startDesk({ signedIn: false });
  const setup = (code: string) =>
    fetch(`http://${fresh.host}/setup?code=${code}`, { headers: { host: fresh.host }, redirect: "manual" });

  const first = await setup(fresh.deps.guard.setupCode);
  expect(first.status).toBe(302);
  expect(first.headers.get("location")).toMatch(/^\/#s=[0-9a-f]{64}$/);
  expect(first.headers.get("set-cookie")).toStartWith(`desk_session_${fresh.host.split(":")[1]}=`);
  expect((await setup(fresh.deps.guard.setupCode)).status).toBe(403);
  expect((await setup("wrong")).status).toBe(403);
  fresh.stop();
});

test("creating a thread appends thread.created with defaults and publishes it", async () => {
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));
  // An empty home, so the owner's own ~/.claude/skills add nothing to the prompt.
  // Only here: the ~ test below needs the real home, which homedir() reads.
  const savedHome = process.env.HOME;
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-routes-home-")));
  process.env.HOME = fakeHome;
  let id: string;
  let tools: unknown;
  try {
    id = await newThread({ title: "Plans" });
    tools = toApiTools(installed() ? builtinTools : builtinTools.filter((tool) => !tool.name.startsWith("browser_")));
  } finally {
    process.env.HOME = savedHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
  const [created] = threadEvents(desk.db, id);
  expect(created!.data).toEqual({
    title: "Plans",
    model: "fake",
    effort: "medium",
    system: expect.stringMatching(/^You are a chat in desk[^]*\n\nBe brief\.$/),
    workspace: desk.deps.defaults.workspace,
    tools,
  });
  expect(published).toEqual(["thread.created"]);
});

// Turning memories off leaves memory's tools out and pins memory.off; a value
// other than false is refused rather than dropped.
test("a new chat may start without instructions or memories, and only false is taken", async () => {
  const plain = threadEvents(desk.db, await newThread({ title: "Plans" }))[0]!.data as EventData["thread.created"];
  const without = threadEvents(desk.db, await newThread({ title: "Plans", instructions: false, memory: false }))[0]!.data;
  const isMemoryTool = (tool: { name: string }) => ["recall", "remember", "forget"].includes(tool.name);
  // Started without instructions, it pins an empty list, which the header reads
  // as "Instructions off"; without memories, memory.off.
  // Nor is it told about memory it doesn't have: the awareness line goes too.
  const system = plain.system.split("\n").filter((line) => !line.startsWith("- Memory:")).join("\n");
  expect(without).toEqual({ ...plain, system, instructions: [], memory: { off: true }, tools: plain.tools!.filter((tool) => !isMemoryTool(tool)) });
  expect((await desk.api("/api/threads", { instructions: true })).status).toBe(400);
  expect((await desk.api("/api/threads", { memory: "off" })).status).toBe(400);
});

test("a named workspace is stored as its real path", async () => {
  const real = join(desk.deps.defaults.workspace, "project");
  mkdirSync(real);
  symlinkSync(real, join(desk.deps.defaults.workspace, "link"));
  const id = await newThread({ workspace: join(desk.deps.defaults.workspace, "link") });
  expect(threadEvents(desk.db, id)[0]!.data).toMatchObject({ workspace: real });
});

test("a leading ~ means the home folder, which can't be a workspace, nor can /", async () => {
  const home = await desk.api("/api/threads", { workspace: "~" });
  expect(home.status).toBe(400);
  expect(await home.text()).toBe(`${homedir()} can't be a workspace: it is / or your home folder`);
  const root = await desk.api("/api/threads", { workspace: "/" });
  expect(await root.text()).toBe("/ can't be a workspace: it is / or your home folder");
});

test("a relative or missing workspace is a 400", async () => {
  const relative = await desk.api("/api/threads", { workspace: "projects/x" });
  expect(relative.status).toBe(400);
  expect(await relative.text()).toContain("absolute");
  const missing = await desk.api("/api/threads", { workspace: join(desk.deps.defaults.workspace, "nope") });
  expect(missing.status).toBe(400);
  expect(await missing.text()).toContain("not an existing folder");
});

test("the thread list marks running threads from the reply loop", async () => {
  const id = await newThread();
  desk.running.add(id);
  const threads = (await (await desk.api("/api/threads")).json()) as ThreadSummary[];
  expect(threads).toEqual([expect.objectContaining({ id, title: "New thread", running: true })]);
});

test("a bad body gets 400 with a readable message", async () => {
  const res = await desk.api("/api/threads", { effort: "extreme" });
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("effort");
});

test("posting a message appends msg.user and starts a reply", async () => {
  const id = await newThread();
  const { eventId } = (await (await postMessage(id, { text: "hi", clientId: "c1" })).json()) as { eventId: string };
  expect(threadEvents(desk.db, id).at(-1)).toMatchObject({ id: eventId, type: "msg.user" });
  expect(desk.started).toEqual([id]);
});

test("a duplicate clientId returns the first event and adds nothing", async () => {
  const id = await newThread();
  const first = await (await postMessage(id, { text: "hi", clientId: "c1" })).json();
  const again = await (await postMessage(id, { text: "hi", clientId: "c1" })).json();
  expect(again).toEqual(first);
  expect(threadEvents(desk.db, id).map((e) => e.type)).toEqual(["thread.created", "thread.renamed", "msg.user"]);
  expect(desk.started).toEqual([id]);
});

test("a message stores its delivery, and an unknown delivery is a 400", async () => {
  const id = await newThread();
  await postMessage(id, { text: "later", clientId: "c1", delivery: "queue" });
  expect(threadEvents(desk.db, id).at(-1)!.data).toEqual({ text: "later", clientId: "c1", delivery: "queue" });
  expect((await postMessage(id, { text: "x", clientId: "c2", delivery: "soon" })).status).toBe(400);
});

test("a duplicate clientId is found in the client_ids table, per thread (#10)", async () => {
  const id = await newThread();
  const { eventId } = (await (await postMessage(id, { text: "hi", clientId: "c1" })).json()) as { eventId: string };
  expect(desk.db.query("SELECT thread, client_id AS clientId, event_id AS eventId FROM client_ids").all()).toEqual([
    { thread: id, clientId: "c1", eventId },
  ]);

  // The table alone answers a retry: a row pointing elsewhere is what comes back.
  desk.db.run("UPDATE client_ids SET event_id = 'from-the-table'");
  expect(await (await postMessage(id, { text: "hi", clientId: "c1" })).json()).toEqual({ eventId: "from-the-table" });
  const other = await newThread();
  expect((await (await postMessage(other, { text: "hi", clientId: "c1" })).json()) as object).not.toEqual({ eventId: "from-the-table" });
});

test("an unknown thread gets 404 and a missing text gets 400", async () => {
  expect((await postMessage("nope", { text: "hi", clientId: "c1" })).status).toBe(404);
  expect((await postMessage(await newThread(), { clientId: "c1" })).status).toBe(400);
});

test("stop says whether a reply was running, and 404s an unknown thread", async () => {
  const id = await newThread();
  const stop = (thread: string) => desk.api(`/api/threads/${thread}/stop`, {});
  const idle = await stop(id);
  expect(idle.status).toBe(200);
  expect(await idle.json()).toEqual({ stopped: false });
  desk.running.add(id);
  expect(await (await stop(id)).json()).toEqual({ stopped: true });
  expect(desk.stopped).toEqual([id, id]);
  expect((await stop("nope")).status).toBe(404);
});

// A chat under `parent`, written as start_chat or the new-thread route writes one.
function childUnder(parent: string, id: string, depth: number) {
  const data = { title: id, model: "fake", effort: "medium", system: "", tools: [], parent: { thread: parent, by: "model", depth } };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "thread.created", data });
}

test("stop with children stops this chat, then the chats running under it", async () => {
  const id = await newThread();
  childUnder(id, "child", 1);
  childUnder("child", "grandchild", 2);
  childUnder(id, "idle", 1);
  desk.running.add(id).add("grandchild");
  const stop = (body: unknown) => desk.api(`/api/threads/${id}/stop`, body);

  expect(await (await stop({})).json()).toEqual({ stopped: true });
  expect(desk.stopped).toEqual([id]);
  expect(await (await stop({ children: true })).json()).toEqual({ stopped: true });
  // An idle child is left alone: stop there would withdraw its peer messages.
  expect(desk.stopped).toEqual([id, id, "grandchild"]);
  expect((await stop({ children: "yes" })).status).toBe(400);
});

test("the log pages after a cursor and rejects a bad one", async () => {
  await newThread();
  await newThread();
  const page = (await (await desk.api("/api/log?after=1&limit=5")).json()) as { events: StoredEvent[]; cursor: number };
  expect(page.events.map((e) => e.cursor)).toEqual([2]);
  expect(page.cursor).toBe(2);
  expect((await desk.api("/api/log?after=-1")).status).toBe(400);
});

test("models come from the model adapter", async () => {
  const models = await (await desk.api("/api/models")).json();
  expect(models).toEqual([{ id: "fake", name: "fake (canned)", contextWindow: 1_000_000, efforts: ["low", "medium", "high", "xhigh", "max"] }]);
});

test("a settings change appends what changed, and nothing for what's already set", async () => {
  const id = await newThread({ model: "claude-opus-5-5", effort: "medium" });
  const types = () => threadEvents(desk.db, id).map((event) => [event.type, event.data]);

  expect((await desk.api(`/api/threads/${id}/settings`, { model: "claude-opus-5-5", effort: "high" })).status).toBe(200);
  expect((await desk.api(`/api/threads/${id}/settings`, { model: "claude-sonnet-5-5" })).status).toBe(200);

  expect(types().slice(1)).toEqual([
    ["thread.effort_changed", { effort: "high" }],
    ["thread.model_changed", { model: "claude-sonnet-5-5" }],
    ["msg.system", { text: expect.stringContaining("You run on claude-sonnet-5-5 from Anthropic.") }],
  ]);
});

test("a settings change is refused while a reply runs, and checked at the boundary", async () => {
  const id = await newThread();
  desk.running.add(id);
  expect((await desk.api(`/api/threads/${id}/settings`, { effort: "low" })).status).toBe(409);
  desk.running.delete(id);

  expect((await desk.api(`/api/threads/${id}/settings`, { effort: "extreme" })).status).toBe(400);
  expect((await desk.api("/api/threads/nope/settings", { effort: "low" })).status).toBe(404);
  expect(threadEvents(desk.db, id)).toHaveLength(1);
});
