// Where a chat works: the folder a new thread may start in, and the owner's
// move of a chat to another folder.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents, threadWorkspace } from "../../src/store/events.ts";
import type { LlmRequest } from "../../src/types.ts";
import { MOVED_NOTE } from "../../src/workspace/change.ts";
import { type Core, startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let ws: string;
let other: string;
let thread: string;
const woken: string[] = [];

async function start(replies?: (core: Core) => ReturnType<typeof createReplies>) {
  desk = startDesk({ replies });
  woken.length = 0;
  if (!replies) desk.deps.replies.wake = (id) => void woken.push(id);
  ws = desk.deps.defaults.workspace;
  other = join(ws, "other");
  mkdirSync(other);
  thread = await newThread({ workspace: ws });
}
beforeEach(() => start());
afterEach(() => desk.stop());

const newThread = async (body: object) => ((await (await desk.api("/api/threads", body)).json()) as { id: string }).id;
const move = (body: object, id = thread) => desk.api(`/api/threads/${id}/workspace`, body);
const append = (id: string, type: string, data: unknown) => appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type, data });
const types = (id = thread) => threadEvents(desk.db, id).map((event) => event.type);

test("a new thread can't start inside a git folder, or in a path that doesn't read as one line", async () => {
  mkdirSync(join(ws, ".git", "objects"), { recursive: true });
  const inGit = await desk.api("/api/threads", { workspace: join(ws, ".git", "objects") });
  expect(inGit.status).toBe(400);
  expect(await inGit.text()).toContain("is inside a git folder's internals");
  const twoLines = await desk.api("/api/threads", { workspace: `${ws}\n/etc` });
  expect(twoLines.status).toBe(400);
  expect(await twoLines.text()).toBe("a folder path can't hold control or invisible characters");
});

test("a move is one transaction: the move, what follows from it, then the note; a relative path is taken from the current folder", async () => {
  append(thread, "perm.rule", { rule: { tool: "run_command", match: "network", effect: "allow" } });
  append(thread, "file.claimed", { path: "a.ts", thread, workspace: ws });
  const asker = await newThread({});
  const sender = { title: "Asker", workspace: ws, provider: "anthropic", trusted: false };
  append(thread, "peer.pending", { message: "m1", kind: "ask", from: { thread: asker }, sender, text: "?", origin: "x", originThread: asker, hops: 1 });
  const before = types().length;
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));

  const res = await move({ path: "other", from: ws, keepRules: true });
  expect(await res.json()).toEqual({ workspace: other, previous: ws, changed: true });
  const written = ["thread.workspace_changed", "perm.rule", "file.released", "peer.withdrawn", "peer.pending", "msg.system"];
  expect(published).toEqual(written);
  expect(types().slice(before)).toEqual(written.filter((type) => type !== "peer.pending"));
  expect(threadEvents(desk.db, thread).at(-1)!.data).toEqual({ text: MOVED_NOTE });
  expect(threadEvents(desk.db, asker).at(-1)!.data).toMatchObject({ kind: "answer", inReplyTo: "m1" });
  expect(woken).toEqual([asker, thread]);
  expect(threadWorkspace(desk.db, thread)).toBe(other);
});

test("each refusal has its status and says why, and nothing is appended", async () => {
  const before = types();
  expect((await move({ path: other, from: ws }, "nope")).status).toBe(404);
  expect((await move({ path: "", from: ws })).status).toBe(400);
  const root = await move({ path: "/", from: ws });
  expect([root.status, await root.text()]).toEqual([400, "/ can't be a workspace: it is / or your home folder"]);
  const missing = await move({ path: "gone", from: ws });
  expect([missing.status, await missing.text()]).toEqual([400, `${join(ws, "gone")} is not an existing folder`]);

  desk.running.add(thread);
  const busy = await move({ path: other, from: ws });
  expect([busy.status, await busy.text()]).toEqual([409, "Wait for the reply to end before moving this chat to another folder."]);
  desk.running.delete(thread);

  // A second tab still shows a folder the chat has left.
  const stale = await move({ path: other, from: other });
  expect([stale.status, await stale.text()]).toEqual([409, `This chat moved to ${ws} meanwhile; check the folder and try again.`]);
  append("old", "thread.created", { title: "Old", model: "m", effort: "medium", system: "s" });
  const preM2 = await move({ path: other, from: "" }, "old");
  expect([preM2.status, await preM2.text()]).toEqual([409, "This thread was made before desk had workspaces. Start a new thread."]);

  const same = await move({ path: join(other, ".."), from: ws });
  expect(await same.json()).toEqual({ workspace: ws, previous: ws, changed: false });
  expect(types()).toEqual(before);
});

test("the picker lists the folders chats work in, most recent first, with the default and why one can't be used", async () => {
  const gone = join(ws, "gone");
  append("t-gone", "thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace: gone });
  await newThread({ workspace: other });
  await newThread({ workspace: other });
  const listed = await (await desk.api("/api/workspaces")).json();
  expect(listed).toEqual([{ path: other, threads: 2 }, { path: gone, threads: 1, problem: `${gone} is not an existing folder` }, { path: ws, threads: 1 }]);
  (desk.deps.defaults as { workspace: string }).workspace = join(other, "..", "other");
  // The default, typed another way, is a folder already listed.
  expect((await (await desk.api("/api/workspaces")).json()) as unknown[]).toHaveLength(3);
});

test("the picker doesn't offer a chat's folder that was swapped for a link", async () => {
  const target = join(ws, "target");
  mkdirSync(target);
  await newThread({ workspace: other });
  renameSync(other, `${other}.old`);
  symlinkSync(target, other);
  const listed = (await (await desk.api("/api/workspaces")).json()) as unknown[];
  expect(listed[0]).toEqual({ path: other, threads: 1, problem: `${other} is now a link to ${target}; desk won't follow it.` });
});

// A real reply loop whose hold and release tell the test when they happen.
const during = { hold: () => {}, release: () => {} };
function realReplies(requests: LlmRequest[]) {
  const llm = createFakeLlm((req) => (requests.push(structuredClone(req)), { text: "ok" }));
  return ({ db, bus, clock }: Core) => {
    const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-test", clock, llm, bus, maxTokens: 1000 });
    const hold = (id: string) => replies.hold(id) && (during.hold(), true);
    return { ...replies, hold, release: (id: string) => (during.release(), replies.release(id)) };
  };
}
const idle = async () => {
  while (desk.deps.replies.isRunning(thread)) await Bun.sleep(2);
};

test("the note reaches the model after the owner's next message, and each request extends the last", async () => {
  desk.stop();
  const requests: LlmRequest[] = [];
  await start(realReplies(requests));
  await desk.api(`/api/threads/${thread}/messages`, { text: "one", clientId: "c1" });
  await idle();
  expect((await move({ path: other, from: ws })).status).toBe(200);
  await desk.api(`/api/threads/${thread}/messages`, { text: "two", clientId: "c2" });
  await idle();
  const [first, second] = requests.map((req) => JSON.stringify(req.messages));
  expect(second!.startsWith(first!.slice(0, -1))).toBe(true);
  expect(requests[1]!.messages.at(-1)!.content).toEqual([{ type: "text", text: "two" }, { type: "text", text: MOVED_NOTE }]);
});

test("what arrives while the move holds the chat isn't lost: a message is stored after the note, another chat's is taken in", async () => {
  desk.stop();
  await start(realReplies([]));
  const sender = { title: "B", workspace: other, provider: "anthropic", trusted: false };
  let posted!: Promise<Response>;
  during.hold = () => (posted = desk.api(`/api/threads/${thread}/messages`, { text: "meanwhile", clientId: "c1" }));
  // Stored after the move's own read, so the move doesn't withdraw it; the chat is still held, so it isn't taken in.
  during.release = () => append(thread, "peer.pending", { message: "m1", kind: "send", from: { thread: "b" }, sender, text: "hi", origin: "x", originThread: "b", hops: 1 });
  expect((await move({ path: other, from: ws })).status).toBe(200);
  during.hold = during.release = () => {};
  await posted;
  await idle();
  const stored = threadEvents(desk.db, thread).filter((event) => event.type === "msg.system" || event.type === "msg.user");
  expect(stored.map((event) => (event.data as { text: string }).text)).toEqual([MOVED_NOTE, expect.stringContaining("message m1"), "meanwhile"]);
});

test("no move while desk drains for a restart: the next desk would go on in the new folder and the model never be told", async () => {
  desk.stop();
  let replies!: ReturnType<typeof createReplies>;
  await start((core) => (replies = realReplies([])(core)));
  await replies.drain(10);
  // Posted during the drain: its execution is logged and left open for the next desk.
  await desk.api(`/api/threads/${thread}/messages`, { text: "list", clientId: "c1" });
  await idle();
  const before = types();
  expect(before.slice(-2)).toEqual(["execution.started", "execution.drained"]);
  const refused = await move({ path: other, from: ws });
  expect([refused.status, await refused.text()]).toEqual([409, "Wait for the reply to end before moving this chat to another folder."]);
  expect(types()).toEqual(before);
});

test("both routes pass the guard: a browser that isn't signed in moves nothing and lists nothing", async () => {
  const signedOut = startDesk({ signedIn: false });
  appendEvent(signedOut.db, "node-test", signedOut.deps.clock, { thread: "t1", type: "thread.created", data: { title: "T", model: "m", effort: "medium", system: "s", workspace: ws } });
  const refused = await signedOut.api("/api/threads/t1/workspace", { path: other, from: ws });
  expect([refused.status, refused.headers.get("cache-control")]).toEqual([401, "no-store"]);
  expect((await signedOut.api("/api/workspaces")).status).toBe(401);
  expect(threadWorkspace(signedOut.db, "t1")).toBe(ws);
  signedOut.stop();
});

test("served end to end: after the owner's move, the next reply's file tools work in the new folder", async () => {
  desk.stop();
  const turns = [{ text: "", toolCalls: [{ name: "read_file", input: { path: "only-here.txt" } }] }];
  const llm = createFakeLlm(() => turns.shift() ?? { text: "ok" });
  const allowAll = () => [{ tool: "*", effect: "allow" as const }];
  await start(({ db, bus, clock }) => createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-test", clock, llm, bus, maxTokens: 1000, ownerRules: allowAll }));
  writeFileSync(join(other, "only-here.txt"), "in the new folder\n");
  expect((await move({ path: other, from: ws })).status).toBe(200);
  await desk.api(`/api/threads/${thread}/messages`, { text: "read it", clientId: "c1" });
  await idle();
  const result = threadEvents(desk.db, thread).find((event) => event.type === "tool.ended")!.data as { status: string; output: string };
  expect(result.status).toBe("completed");
  expect(result.output).toContain("in the new folder");
});
