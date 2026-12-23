import { expect, test } from "bun:test";
import { createBus } from "../../src/bus.ts";
import { importHash, type ChatItem, type ChatToImport } from "../../src/import/events.ts";
import { existingRecords, keyOf, planFor } from "../../src/import/existing.ts";
import { writeChat, type PreparedChat, type WriteDeps } from "../../src/import/write.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations, eventsOfTypes, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";

const KEY = keyOf("work-harness", "c1");

function setup(extra: Partial<WriteDeps> = {}): WriteDeps {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  return { db, node: "node-a", clock: createClock(), ...extra };
}

function chatOf(texts: string[]): ChatToImport {
  const items: ChatItem[] = texts.map((text) => ({ kind: "message", role: "user", text }));
  return { source: "work-harness", id: "c1", title: "Billing", items, skipped: {} };
}

// What the worker sends: the hash, and the hash of as many items as the record has.
function prepared(deps: WriteDeps, chat: ChatToImport): PreparedChat {
  const known = existingRecords(deps.db).get(KEY)?.messages;
  const prefixHash = known === undefined ? undefined : importHash(chat.items, known);
  return { chat, label: chat.id, hash: importHash(chat.items), prefixHash, findings: [], bytes: 0 };
}

async function importChat(deps: WriteDeps, chat: ChatToImport) {
  const read = prepared(deps, chat);
  const plan = planFor(existingRecords(deps.db).get(KEY), { count: chat.items.length, ...read });
  const finished = await writeChat(deps, read, plan, "batch-1");
  return { plan, finished };
}

function indexesOf(deps: WriteDeps, thread: string): number[] {
  return threadEvents(deps.db, thread).flatMap((event) => (event.type === "import.message" ? [(event.data as EventData["import.message"]).i] : []));
}

test("the same chat again is already here; a grown one gets only its new items", async () => {
  const deps = setup();
  expect((await importChat(deps, chatOf(["a", "b"]))).plan.kind).toBe("new");
  expect((await importChat(deps, chatOf(["a", "b"]))).plan.kind).toBe("same");
  const { plan } = await importChat(deps, chatOf(["a", "b", "c"]));
  expect(plan).toMatchObject({ kind: "grown", from: 2 });

  const record = existingRecords(deps.db).get(KEY)!;
  expect(record).toMatchObject({ messages: 3, next: 3, finished: true, hash: importHash(chatOf(["a", "b", "c"]).items) });
  expect(indexesOf(deps, record.thread)).toEqual([0, 1, 2]);
});

test("a changed chat is a new record, titled so, and the old one stays", async () => {
  const deps = setup();
  await importChat(deps, chatOf(["a", "b"]));
  const first = existingRecords(deps.db).get(KEY)!.thread;
  const { plan } = await importChat(deps, chatOf(["rewritten", "b", "c"]));
  expect(plan.kind).toBe("changed");

  const titles = eventsOfTypes(deps.db, ["thread.created"]).map((event) => (event.data as EventData["thread.created"]).title);
  const day = new Date().toISOString().slice(0, 10);
  expect(titles).toEqual(["Billing", `Billing (changed since ${day})`]);
  expect(existingRecords(deps.db).get(KEY)!.thread).not.toBe(first);
  expect(indexesOf(deps, first)).toEqual([0, 1]);
});

test("a cancelled chat is unfinished, and the next run appends from its last item", async () => {
  const deps = setup({ slices: { events: 2, ms: Infinity, yields: false } });
  const controller = new AbortController();
  const read = prepared(deps, chatOf(["a", "b", "c", "d"]));
  const written = writeChat(deps, read, { kind: "new" }, "batch-1", { signal: controller.signal, onSlice: () => controller.abort() });
  expect(await written).toBe(false);

  const record = existingRecords(deps.db).get(KEY)!;
  expect(record).toMatchObject({ finished: false, next: 1, messages: 0 });
  expect(eventsOfTypes(deps.db, ["import.complete"])).toEqual([]);
  const { plan, finished } = await importChat(deps, chatOf(["a", "b", "c", "d"]));
  expect(plan).toMatchObject({ kind: "unfinished", from: 1 });
  expect(finished).toBe(true);
  expect(indexesOf(deps, record.thread)).toEqual([0, 1, 2, 3]);
});

test("slices stay under 300 events, 100 while a reply runs, and the time limit", async () => {
  const texts = Array.from({ length: 1000 }, (_, i) => `message ${i}`);
  const sizes = async (extra: Partial<WriteDeps>) => {
    const counts: number[] = [];
    // A clock that stands still, so a loaded machine can't end a slice early.
    await writeChat(setup({ now: () => 0, ...extra }), prepared(setup(), chatOf(texts)), { kind: "new" }, "b", { onSlice: (events) => counts.push(events.length) });
    expect(counts.reduce((sum, n) => sum + n)).toBe(1002);
    return Math.max(...counts);
  };
  expect(await sizes({})).toBe(300);
  expect(await sizes({ replyRunning: () => true })).toBe(100);
  let ms = 0;
  expect(await sizes({ now: () => ms++ })).toBe(15);
});

test("between slices it yields, catches search up, and never publishes import.message", async () => {
  const published: string[] = [];
  const bus = createBus();
  bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));
  let catchUps = 0;
  const deps = setup({ bus, search: { catchUp: () => catchUps++, search: () => [], titles: () => [] }, now: () => 0 });
  let slicesBeforeYield = -1;
  let slices = 0;
  setImmediate(() => (slicesBeforeYield = slices));
  const texts = Array.from({ length: 700 }, (_, i) => `m${i}`);
  await writeChat(deps, prepared(deps, chatOf(texts)), { kind: "new" }, "b", { onSlice: () => slices++ });

  expect(slices).toBe(3);
  expect(slicesBeforeYield).toBe(1);
  expect(catchUps).toBe(3);
  expect(published).toEqual(["thread.created", "import.complete"]);
});

test("each message counts the secrets replaced in it", async () => {
  const deps = setup();
  const read = prepared(deps, chatOf(["key [redacted: openai key]", "plain"]));
  read.findings = [{ message: 0, kind: "openai key", mask: "sk-… (34 chars)", replaced: true }, { kind: "jwt", mask: "eyJ… (60 chars)", replaced: true }];
  await writeChat(deps, read, { kind: "new" }, "b");
  const messages = eventsOfTypes(deps.db, ["import.message"]).map((event) => event.data as EventData["import.message"]);
  expect(messages.map((message) => message.redacted)).toEqual([1, undefined]);
});
