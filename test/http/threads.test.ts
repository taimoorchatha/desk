// The owner renames and archives threads, and starts one under another,
// through the threads routes.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { appendEvent, listThreads, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// The child-chat limits are read from desk's home: a fake one, never ~/.desk.
const savedHome = config.home;
beforeAll(() => {
  config.home = join(realpathSync(mkdtempSync(join(tmpdir(), "desk-threads-home-"))), ".desk");
  mkdirSync(config.home);
});
afterAll(() => (config.home = savedHome));

let desk: ReturnType<typeof startDesk>;

beforeEach(() => (desk = startDesk()));
afterEach(() => desk.stop());

async function newThread(): Promise<string> {
  const res = await desk.api("/api/threads", {});
  return ((await res.json()) as { id: string }).id;
}

function ofType(thread: string, type: string) {
  return threadEvents(desk.db, thread).filter((event) => event.type === type);
}

test("a rename appends one thread.renamed, publishes it, and retitles the thread", async () => {
  const id = await newThread();
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));

  const res = await desk.api(`/api/threads/${id}/rename`, { title: "  Fix the build " });

  expect(res.status).toBe(200);
  expect(ofType(id, "thread.renamed").map((event) => event.data)).toEqual([{ title: "Fix the build" }]);
  expect(published).toEqual(["thread.renamed"]);
  expect(listThreads(desk.db).find((thread) => thread.id === id)?.title).toBe("Fix the build");
});

test("renaming to the same title appends nothing", async () => {
  const id = await newThread();
  await desk.api(`/api/threads/${id}/rename`, { title: "Once" });
  await desk.api(`/api/threads/${id}/rename`, { title: "Once" });
  expect(ofType(id, "thread.renamed").length).toBe(1);
});

test("a rename is refused for an empty or too long title, and for no such thread", async () => {
  const id = await newThread();
  expect((await desk.api(`/api/threads/${id}/rename`, { title: "   " })).status).toBe(400);
  expect((await desk.api(`/api/threads/${id}/rename`, { title: "x".repeat(201) })).status).toBe(400);
  expect((await desk.api(`/api/threads/${id}/rename`, {})).status).toBe(400);
  expect((await desk.api("/api/threads/nope/rename", { title: "x" })).status).toBe(404);
  expect(ofType(id, "thread.renamed")).toEqual([]);
});

const archive = (id: string, archived: unknown) => desk.api(`/api/threads/${id}/archive`, { archived });

test("archiving appends thread.archived and marks the summary; restoring clears it", async () => {
  const id = await newThread();
  expect((await archive(id, true)).status).toBe(200);
  await archive(id, true);
  expect(ofType(id, "thread.archived").map((event) => event.data)).toEqual([{ archived: true }]);
  const listed = async () => ((await (await desk.api("/api/threads")).json()) as { id: string; archived?: boolean }[]).find((t) => t.id === id);
  expect((await listed())?.archived).toBe(true);

  expect((await archive(id, false)).status).toBe(200);
  expect(ofType(id, "thread.archived").map((event) => event.data)).toEqual([{ archived: true }, { archived: false }]);
  expect(await listed()).not.toHaveProperty("archived");
});

test("archiving is refused while the thread replies, and restoring is not", async () => {
  const id = await newThread();
  await archive(id, true);
  desk.running.add(id);
  expect((await archive(id, false)).status).toBe(200);
  const refused = await archive(id, true);
  expect(refused.status).toBe(409);
  expect(await refused.text()).toBe("Stop the reply before archiving this thread");
  expect(ofType(id, "thread.archived").length).toBe(2);
});

test("an archive needs a boolean and a thread", async () => {
  const id = await newThread();
  expect((await archive(id, "yes")).status).toBe(400);
  expect((await archive("nope", true)).status).toBe(404);
  expect(ofType(id, "thread.archived")).toEqual([]);
});

const pin = (id: string, body: unknown) => desk.api(`/api/threads/${id}/pin`, body);
const pinOrderOf = async (id: string) => ((await (await desk.api("/api/threads")).json()) as { id: string; pinOrder?: number }[]).find((t) => t.id === id)?.pinOrder;

test("pinning appends thread.pinned in the order pinned; a reorder and an unpin follow", async () => {
  const [a, b] = [await newThread(), await newThread()];
  expect((await pin(a, { pinned: true })).status).toBe(200);
  await pin(b, { pinned: true });
  expect([await pinOrderOf(a), await pinOrderOf(b)]).toEqual([1, 2]);
  expect(ofType(b, "thread.pinned").map((event) => event.data)).toEqual([{ pinned: true, order: 2 }]);

  await pin(b, { pinned: true, order: 0.5 });
  expect(await pinOrderOf(b)).toBe(0.5);
  await pin(b, { pinned: false });
  expect(await pinOrderOf(b)).toBeUndefined();
  expect(ofType(b, "thread.pinned").map((event) => event.data)).toEqual([{ pinned: true, order: 2 }, { pinned: true, order: 0.5 }, { pinned: false }]);
});

test("pinning twice or unpinning an unpinned chat appends nothing", async () => {
  const id = await newThread();
  await pin(id, { pinned: false });
  await pin(id, { pinned: true, order: 3 });
  await pin(id, { pinned: true, order: 3 });
  expect(ofType(id, "thread.pinned").length).toBe(1);
});

test("a pin needs a boolean and a thread, and only a chat that is not archived can be pinned", async () => {
  const id = await newThread();
  expect((await pin(id, { pinned: "yes" })).status).toBe(400);
  expect((await pin(id, { pinned: true, order: "first" })).status).toBe(400);
  expect((await pin("nope", { pinned: true })).status).toBe(404);
  await archive(id, true);
  expect((await pin(id, { pinned: true })).status).toBe(409);
  const branch = "branch";
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: branch, type: "thread.created", data: { ...(threadEvents(desk.db, id)[0]!.data as object), branch: { chat: id, from: id, after: null, through: "x", how: "after" } } });
  expect((await pin(branch, { pinned: true })).status).toBe(409);
  expect(ofType(id, "thread.pinned")).toEqual([]);
  expect(ofType(branch, "thread.pinned")).toEqual([]);
});

test("archiving a pinned chat unpins it, and restoring does not pin it again", async () => {
  const id = await newThread();
  await pin(id, { pinned: true });
  await archive(id, true);
  expect(ofType(id, "thread.pinned").map((event) => event.data)).toEqual([{ pinned: true, order: 1 }, { pinned: false }]);
  expect(await pinOrderOf(id)).toBeUndefined();
  await archive(id, false);
  expect(await pinOrderOf(id)).toBeUndefined();
  expect(ofType(id, "thread.pinned").length).toBe(2);
});

test("archiving a chat unpins the pinned chat under it too", async () => {
  const parent = await newThread();
  const child = ((await (await desk.api("/api/threads", { parent })).json()) as { id: string }).id;
  await pin(child, { pinned: true });
  await archive(parent, true);
  expect(await pinOrderOf(child)).toBeUndefined();
  expect(isArchived(child)).toBe(true);
});

// A POST whose body is held until `send` is called, so another request can land in between.
function slowPost(path: string, body: unknown) {
  let send = () => {};
  const held = new Promise<void>((resolve) => (send = resolve));
  const stream = new ReadableStream({
    async pull(controller) {
      await held;
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
    },
  });
  const headers = { ...desk.headers, "content-type": "application/json" };
  const response = fetch(`http://${desk.host}${path}`, { method: "POST", headers, body: stream, duplex: "half" } as RequestInit);
  return { response, send };
}

test("a rename whose body arrives after another rename still lands", async () => {
  const id = await newThread();
  await desk.api(`/api/threads/${id}/rename`, { title: "First" });
  const slow = slowPost(`/api/threads/${id}/rename`, { title: "First" });
  await Bun.sleep(50);
  await desk.api(`/api/threads/${id}/rename`, { title: "Second" });
  slow.send();
  expect((await slow.response).status).toBe(200);
  expect(ofType(id, "thread.renamed").map((event) => event.data)).toEqual([{ title: "First" }, { title: "Second" }, { title: "First" }]);
});

test("an archive whose body arrives after another archive appends nothing more", async () => {
  const id = await newThread();
  const slow = slowPost(`/api/threads/${id}/archive`, { archived: true });
  await Bun.sleep(50);
  await archive(id, true);
  slow.send();
  expect((await slow.response).status).toBe(200);
  expect(ofType(id, "thread.archived").length).toBe(1);
});

async function childOf(parent: string): Promise<Response> {
  return desk.api("/api/threads", { parent });
}
const createdOf = (thread: string) => ofType(thread, "thread.created")[0]!.data as EventData["thread.created"];

test("a new chat under another records the owner's link, and its summary carries it", async () => {
  const parent = await newThread();
  const res = await childOf(parent);
  expect(res.status).toBe(200);
  const child = ((await res.json()) as { id: string }).id;
  expect(createdOf(child).parent).toEqual({ thread: parent, by: "owner", depth: 1 });
  const grandchild = ((await (await childOf(child)).json()) as { id: string }).id;
  expect(createdOf(grandchild).parent).toEqual({ thread: child, by: "owner", depth: 2 });

  const listed = (await (await desk.api("/api/threads")).json()) as Record<string, unknown>[];
  expect(listed.find((t) => t.id === grandchild)).toMatchObject({ parent: child, childBy: "owner", depth: 2 });
  expect(listed.find((t) => t.id === parent)).not.toHaveProperty("parent");
});

test("chats nest at most maxDepth deep, read from permissions.json", async () => {
  writeFileSync(join(config.home, "permissions.json"), JSON.stringify({ limits: { children: { maxDepth: 1 } } }));
  try {
    const parent = await newThread();
    const child = ((await (await childOf(parent)).json()) as { id: string }).id;
    const refused = await childOf(child);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toBe("Chats nest at most 1 deep. Start this one under a chat higher up.");
  } finally {
    writeFileSync(join(config.home, "permissions.json"), "{}");
  }
});

test("a new chat starts only under a chat that exists and replies", async () => {
  const before = listThreads(desk.db).length;
  expect((await childOf("nope")).status).toBe(404);
  const tools: [] = [];
  const btw = { title: "Q", model: "fake", effort: "medium", system: "", tools, kind: "btw" };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "side", type: "thread.created", data: btw });
  const record = { ...btw, kind: "imported", imported: { source: "claude", id: "x", batch: "b", format: 1 } };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "record", type: "thread.created", data: record });
  const agent = { ...btw, kind: undefined, parent: { thread: "side", by: "workflow", depth: 1 } };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "agent", type: "thread.created", data: agent });
  for (const parent of ["side", "record", "agent"]) {
    const refused = await childOf(parent);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toBe("A new chat can only start under a chat.");
  }
  expect(listThreads(desk.db).length).toBe(before + 3);
});

const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const isArchived = (id: string) => listThreads(desk.db).find((thread) => thread.id === id)?.archived === true;

test("archiving a chat archives the chats under it in one go, and restoring brings them back", async () => {
  const parent = await newThread();
  const child = await idOf(await childOf(parent));
  const grandchild = await idOf(await childOf(child));
  const other = await newThread();
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.thread));

  expect((await archive(parent, true)).status).toBe(200);
  expect([parent, child, grandchild].map(isArchived)).toEqual([true, true, true]);
  expect(isArchived(other)).toBe(false);
  expect(published.sort()).toEqual([parent, child, grandchild].sort());

  expect((await archive(parent, false)).status).toBe(200);
  expect([parent, child, grandchild].map(isArchived)).toEqual([false, false, false]);
  expect(ofType(child, "thread.archived").map((event) => event.data)).toEqual([{ archived: true }, { archived: false }]);
});

test("a chat under another archives alone; archiving its parent is refused while it runs", async () => {
  const parent = await newThread();
  const child = await idOf(await childOf(parent));
  expect((await archive(child, true)).status).toBe(200);
  expect([isArchived(parent), isArchived(child)]).toEqual([false, true]);
  await archive(child, false);

  desk.running.add(child);
  const refused = await archive(parent, true);
  expect(refused.status).toBe(409);
  expect(await refused.text()).toBe("Stop the chats running under this one before archiving it");
  expect([isArchived(parent), isArchived(child)]).toEqual([false, false]);
});

// A branch or side question of `chat`, as the branch and btw routes write one.
function branchOf(chat: string, id: string, how: "after" | "btw") {
  const kind = how === "btw" ? { kind: "btw" as const } : {};
  const data = { title: id, model: "fake", effort: "medium", system: "", tools: [], ...kind, branch: { chat, from: chat, after: null, through: "x", how } };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "thread.created", data });
}

test("restoring a chat brings back only what archiving it put away", async () => {
  const parent = await newThread();
  const child = await idOf(await childOf(parent));
  const putAway = await idOf(await childOf(parent));
  branchOf(child, "side-question", "btw");
  branchOf(child, "child-branch", "after");
  for (const id of [putAway, "side-question", "child-branch"]) await archive(id, true);

  await archive(parent, true);
  await archive(parent, false);
  expect([parent, child].map(isArchived)).toEqual([false, false]);
  expect([putAway, "side-question", "child-branch"].map(isArchived)).toEqual([true, true, true]);

  // A restore of a chat that isn't archived brings back nothing under it.
  await archive(child, true);
  await archive(parent, false);
  expect(isArchived(child)).toBe(true);
});

test("a chat started in a branch counts as under the chat: it blocks the archive while it runs, then goes and comes back with it", async () => {
  const chat = await newThread();
  branchOf(chat, "branch", "after");
  const underBranch = await idOf(await childOf("branch"));

  desk.running.add(underBranch);
  expect((await archive(chat, true)).status).toBe(409);
  desk.running.delete(underBranch);

  await archive(chat, true);
  expect([chat, underBranch].map(isArchived)).toEqual([true, true]);
  await archive(chat, false);
  expect([chat, underBranch].map(isArchived)).toEqual([false, false]);
});
