// Invariant 1: the projection tables are only a fold of the log. A mixed
// workload runs through the real routes and reply loop, then the tables are
// spoilt and rebuilt from the log alone, and must match what was there.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, rebuildProjections, threadEvents } from "../../src/store/events.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import { startDesk } from "../http/server.ts";
import { announced } from "../peers/desk.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-rebuild-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

function projections(db: Database) {
  return {
    threads: db.query("SELECT * FROM threads ORDER BY id").all(),
    clientIds: db.query("SELECT * FROM client_ids ORDER BY thread, client_id").all(),
    permModes: db.query("SELECT * FROM perm_modes ORDER BY thread").all(),
  };
}

// A's first turn sends chat B a message; B's first turn reads it; later turns say ok.
async function mixedWorkload() {
  let b = "";
  const llm = createFakeLlm((req) => {
    if (req.messages.length > 1) return { text: "ok" };
    const isReleased = JSON.stringify(req.messages[0]!.content).includes("[desk]");
    if (isReleased) return { text: "", toolCalls: [{ name: "read_message", input: { message: announced(req) } }] };
    return { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: b, text: "hello from A" } }] };
  });
  let replies!: ReturnType<typeof createReplies>;
  const allowAll = () => [{ tool: "*", effect: "allow" as const }];
  desk = startDesk({
    replies: ({ db, bus, clock }) =>
      (replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-test", clock, llm, bus, maxTokens: 1000, tools: builtinTools, ownerRules: allowAll })),
  });
  const newThread = async (body: object) => ((await (await desk.api("/api/threads", body)).json()) as { id: string }).id;
  const a = await newThread({});
  b = await newThread({ title: "Chat B" });
  // A in YOLO from the start, so its replies count toward the session.
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: a, type: "perm.mode_changed", data: { mode: "yolo", by: "owner", capTokens: 1000 } });
  const idle = async () => {
    while (replies.isRunning(a) || replies.isRunning(b)) await Bun.sleep(2);
  };

  await desk.api(`/api/threads/${a}/messages`, { text: "tell B hello", clientId: "c1" });
  // A client's retry, which the route answers with the first copy.
  await desk.api(`/api/threads/${a}/messages`, { text: "tell B hello", clientId: "c1" });
  while (threadEvents(desk.db, b).filter((event) => event.type === "msg.assistant").length < 2) await Bun.sleep(2);
  await idle();
  await desk.api(`/api/threads/${b}/messages`, { text: "thanks", clientId: "c2" });
  await idle();
  await desk.api(`/api/threads/${b}/settings`, { model: "claude-opus-5-5" });
  // B is pinned, and A pinned then archived, which unpins it.
  await desk.api(`/api/threads/${b}/pin`, { pinned: true });
  await desk.api(`/api/threads/${a}/pin`, { pinned: true });
  await desk.api(`/api/threads/${a}/archive`, { archived: true });

  // Redacting A's first message blanks the title it gave A; B's released one belongs to A.
  const ownFirst = threadEvents(desk.db, a).find((event) => event.type === "msg.user")!;
  const released = threadEvents(desk.db, b).find((event) => event.type === "msg.user")!;
  expect((await desk.api(`/api/threads/${a}/redact`, { eventId: ownFirst.id, reason: "leak" })).status).toBe(200);
  expect((await desk.api(`/api/threads/${b}/redact`, { eventId: released.id, reason: "leak" })).status).toBe(200);
  // The owner's rename of B is redacted too, which blanks B's row title.
  await desk.api(`/api/threads/${b}/rename`, { title: "Chat B, key sk-1" });
  const ownerRename = threadEvents(desk.db, b).findLast((event) => event.type === "thread.renamed")!;
  expect((await desk.api(`/api/threads/${b}/redact`, { eventId: ownerRename.id, reason: "leak" })).status).toBe(200);
  // B moves twice; the row holds only the last folder.
  const first = desk.deps.defaults.workspace;
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: b, type: "thread.workspace_changed", data: { workspace: "/w2", previous: first, by: "owner" } });
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: b, type: "thread.workspace_changed", data: { workspace: "/w3", previous: "/w2", by: "owner" } });
  // A branch of A, and a branch of that branch, as the fork route writes them.
  const root = threadEvents(desk.db, a)[0]!.data as object;
  const reply = threadEvents(desk.db, a).find((event) => event.type === "msg.assistant")!.id;
  const fork = (thread: string, from: string, after: string | null) => {
    const branch = { chat: a, from, after, through: reply, how: "after" };
    appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type: "thread.created", data: { ...root, branch } });
  };
  fork("branch", a, reply);
  fork("branch-of-branch", "branch", null);
  return { a, b, released, reply };
}

test("the projection tables rebuilt from the log equal the live ones", async () => {
  const { a, b, released, reply } = await mixedWorkload();
  const live = projections(desk.db);
  expect(live.threads).toContainEqual(expect.objectContaining({ id: a, title: "[redacted]", workspace: desk.deps.defaults.workspace, archived: 1, chat: a }));
  expect(live.threads).toContainEqual(expect.objectContaining({ id: b, title: "[redacted]", workspace: "/w3", chat: b, branch_from: null, pin_order: 1 }));
  expect(live.threads).toContainEqual(expect.objectContaining({ id: a, pin_order: null }));
  expect(live.threads).toContainEqual(expect.objectContaining({ id: "branch", chat: a, branch_from: a, branch_after: reply }));
  expect(live.threads).toContainEqual(expect.objectContaining({ id: "branch-of-branch", chat: a, branch_from: "branch", branch_after: null }));
  expect(live.clientIds.map((row: any) => [row.thread, row.client_id])).toEqual([
    [a, "c1"],
    [b, "c2"],
  ]);
  expect((released.data as { from?: unknown }).from).toBeDefined();
  expect(live.permModes).toEqual([expect.objectContaining({ thread: a, mode: "yolo", cap: 1000, spent: expect.any(Number) })]);
  expect((live.permModes[0] as { spent: number }).spent).toBeGreaterThan(0);

  desk.db.run("UPDATE threads SET title = 'stale', updated_at = 'never', workspace = '/stale', archived = 0, pin_order = 99");
  desk.db.run("UPDATE threads SET chat = 'stale', branch_from = 'stale', branch_after = 'stale', kind = 'stale'");
  desk.db.run("INSERT INTO threads (id, title, model, updated_at, workspace) VALUES ('ghost', 'x', 'y', 'z', '/ghost')");
  desk.db.run("DELETE FROM client_ids");
  desk.db.run("UPDATE perm_modes SET spent = 0, mode = 'default', unit = 'stale'");
  desk.db.run("INSERT INTO perm_modes VALUES ('ghost', 'yolo', 0, 1, 1, 'turns')");
  rebuildProjections(desk.db);

  expect(projections(desk.db)).toEqual(live);
});
