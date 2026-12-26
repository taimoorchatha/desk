// Continuing an imported record in place (#127): the chat that carries it is
// marked inPlace, a record has at most one, and a second send learns the
// first's id so the page posts there instead of making another chat.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EARLIER_SQL, IN_PLACE_SQL } from "../../src/import/continue.ts";
import { type ChatItem, createdEvent, messageEvents } from "../../src/import/events.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-in-place-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
let noShared: ReturnType<typeof spyOn>;
beforeEach(() => {
  desk = startDesk();
  noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);
});
afterEach(() => {
  noShared.mockRestore();
  desk.stop();
});

const SHORT: ChatItem[] = [
  { kind: "message", role: "user", text: "Why does the upload test fail?" },
  { kind: "message", role: "assistant", text: "The retry is missing." },
];

function record(thread: string): void {
  const chat = { source: "codex", id: `codex-${thread}`, title: "Fix the upload test", items: SHORT, skipped: {} };
  for (const input of [createdEvent(chat, thread, "batch-1"), ...messageEvents(chat, thread)]) appendEvent(desk.db, desk.deps.node, desk.deps.clock, input);
}

const created = (thread: string) => threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"];

async function inPlace(body: object = {}): Promise<Response> {
  return desk.api("/api/imports/records/rec/continue", { how: "whole", text: "What did we decide?", clientId: "c-1", inPlace: true, ...body });
}

test("continuing in place makes the chat that stands in for the record, marked inPlace, with the usual first request", async () => {
  record("rec");
  const before = threadEvents(desk.db, "rec");
  const res = await inPlace();
  expect(res.status).toBe(200);
  const { id, existing } = (await res.json()) as { id: string; existing?: boolean };
  expect(existing).toBeUndefined();
  expect(threadEvents(desk.db, id).map((event) => event.type)).toEqual(["thread.created", "msg.system", "msg.user"]);
  const through = eventsOfTypes(desk.db, ["import.message"], "rec").at(-1)!.id;
  expect(created(id).continues).toEqual({ record: "rec", through, how: "whole", inPlace: true });
  expect(created(id).parent).toBeUndefined();
  expect(desk.started).toEqual([id]);
  expect(threadEvents(desk.db, "rec")).toEqual(before);
});

test("a record has one in-place chat: a second send answers with it and writes nothing, while a retry is still the retry", async () => {
  record("rec");
  const first = (await (await inPlace()).json()) as { id: string };
  const retry = (await (await inPlace()).json()) as { id: string; existing?: boolean };
  expect(retry).toEqual({ id: first.id });
  const second = await inPlace({ clientId: "c-2", text: "And then?" });
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ id: first.id, existing: true });
  expect(threadEvents(desk.db, first.id).filter((event) => event.type === "msg.user")).toHaveLength(1);
  expect(desk.started).toEqual([first.id]);

  // A new chat that carries the record is still made beside it.
  const beside = (await (await desk.api("/api/imports/records/rec/continue", { how: "whole", text: "Again", clientId: "c-3" })).json()) as { id: string };
  expect(beside.id).not.toBe(first.id);
  expect(created(beside.id).continues?.inPlace).toBeUndefined();
});

test("only a reply continues in place: summarize, Find memories and Continue from here are refused with it", async () => {
  record("rec");
  const at = eventsOfTypes(desk.db, ["import.message"], "rec")[1]!.id;
  for (const body of [{ how: "summarize", text: undefined }, { how: "memories", text: undefined }, { at }]) {
    const res = await inPlace(body);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Only a reply continues a chat in place");
  }
});

test("an agent continues in place too", async () => {
  record("rec");
  desk.deps.models = async () => [
    { id: "fake", name: "fake", contextWindow: 200_000, efforts: ["low", "medium", "high"] },
    { id: "codex", name: "Codex", provider: "codex", efforts: [], contextWindow: 0, tools: "native" },
  ];
  const { id } = (await (await inPlace({ provider: "codex", model: "codex" })).json()) as { id: string };
  expect(created(id)).toMatchObject({ provider: "codex", model: "codex", continues: { record: "rec", how: "whole", inPlace: true } });
});

// Invariant 5: the send's write transaction reads the record's own chats by
// index, not every chat's thread.created (about 70 ms at 3,000 chats before).
test("finding a record's chats reads the events_continues index", () => {
  const plan = (sql: string, ...args: string[]) => desk.db.query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail).join("; ");
  expect(plan(IN_PLACE_SQL, "rec")).toContain("USING INDEX events_continues");
  expect(plan(EARLIER_SQL, "c-1", "rec", "whole")).toContain("USING INDEX events_continues");
});
