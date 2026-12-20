// Continuing an imported record in a new desk chat: the route, whole and
// recent, in one transaction; the record itself stays as it was.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatItem, createdEvent, messageEvents } from "../../src/import/events.ts";
import { transcript } from "../../src/import/transcript.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../../src/store/events.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  desk = startDesk();
});

afterEach(() => desk.stop());

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

// A finished record of a synthetic Codex chat, as the import writer leaves it.
function record(thread: string, items: ChatItem[], opts: { complete?: boolean } = {}): void {
  const chat = { source: "codex", id: `codex-${thread}`, title: "Fix the upload test", cwd: "/work/api", items, skipped: {} };
  const events = [createdEvent(chat, thread, "batch-1"), ...messageEvents(chat, thread)];
  const kept = opts.complete === false ? events.slice(0, -1) : events;
  for (const input of kept) appendEvent(desk.db, desk.deps.node, desk.deps.clock, input);
}

const SHORT: ChatItem[] = [
  { kind: "message", role: "user", text: "Why does the upload test fail?", at: "2026-08-12T14:03:00Z" },
  { kind: "call", id: "call_7", name: "shell", input: '{"command":["npm","test"]}' },
  { kind: "result", call: "call_7", status: "completed", output: "1 failing" },
  { kind: "message", role: "assistant", text: "The retry is missing.", model: "gpt-5.5-codex", thinking: "hidden" },
];

const created = (thread: string) => threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"];
const messagesOf = (thread: string) => eventsOfTypes(desk.db, ["import.message"], thread);

async function continueRecord(thread: string, body: object): Promise<Response> {
  return desk.api(`/api/imports/records/${thread}/continue`, { how: "whole", text: "What did we decide?", clientId: "c-1", ...body });
}

test("continuing a short record makes a new chat whose first request is [owner's text, transcript]", async () => {
  record("rec", SHORT);
  const before = threadEvents(desk.db, "rec");
  const res = await continueRecord("rec", {});
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  expect(threadEvents(desk.db, id).map((event) => event.type)).toEqual(["thread.created", "msg.system", "msg.user"]);
  const messages = messagesOf("rec");
  expect(created(id).continues).toEqual({ record: "rec", through: messages.at(-1)!.id, how: "whole" });
  expect(created(id).title).toBe("Fix the upload test");
  expect(created(id).kind).toBeUndefined();
  expect(desk.started).toEqual([id]);

  // desk's usual prompt and tools for a new chat on the same model and folder.
  const plain = (await (await desk.api("/api/threads", { model: "fake" })).json()) as { id: string };
  expect(created(id).system).toBe(created(plain.id).system);
  expect(created(id).tools).toEqual(created(plain.id).tools);
  expect(created(id).tools!.length).toBeGreaterThan(0);

  const note = transcript({ title: "Fix the upload test", source: "codex", cwd: "/work/api" }, messages).text;
  const first = buildRequest(threadEvents(desk.db, id), { maxTokens: 1000 });
  expect(first.system).toEqual(expect.anything());
  expect(first.messages).toHaveLength(1);
  expect(first.messages[0]!.content).toEqual([
    { type: "text", text: "What did we decide?" },
    { type: "text", text: note },
  ]);
  expect(note).toContain("[tool call shell · call_7]");
  expect(JSON.stringify(first)).not.toContain('"tool_use"');

  // A second message's request starts with the first's bytes.
  const user = threadEvents(desk.db, id).at(-1)!;
  const reply = { executionId: "e-1", model: "fake", content: [{ type: "text", text: "We add a retry." }], stopReason: "end_turn", usage };
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: id, type: "msg.assistant", parent: user.id, data: reply });
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: id, type: "msg.user", data: { text: "Do it", clientId: "c-2" } });
  const second = buildRequest(threadEvents(desk.db, id), { maxTokens: 1000 });
  expect(JSON.stringify(second.messages[0])).toBe(JSON.stringify(first.messages[0]));

  // The record is read-only: nothing was written to it.
  expect(threadEvents(desk.db, "rec")).toEqual(before);
});

test("a retry with the same clientId answers with the first chat and makes no second", async () => {
  record("rec", SHORT);
  const first = (await (await continueRecord("rec", {})).json()) as { id: string };
  const again = (await (await continueRecord("rec", {})).json()) as { id: string };
  expect(again.id).toBe(first.id);
  const continued = desk.db.query("SELECT COUNT(*) AS n FROM events WHERE type = 'thread.created' AND json_extract(raw, '$.data.continues.record') = 'rec'").get();
  expect(continued).toEqual({ n: 1 });
  expect(desk.started).toEqual([first.id]);
});

// A 10,000-token window: the budget is 4,000 tokens, 14,000 characters.
function smallWindow() {
  desk.deps.models = async () => [{ id: "fake", name: "fake", contextWindow: 10_000, efforts: ["low", "medium", "high"] }];
}

const LONG: ChatItem[] = Array.from({ length: 30 }, (_, n) => ({
  kind: "message" as const,
  role: n % 2 === 0 ? ("user" as const) : ("assistant" as const),
  text: `message ${n} `.padEnd(1_000, "."),
  at: `2026-03-${String(n + 1).padStart(2, "0")}T10:00:00Z`,
}));

test("a record over the budget can't go whole; the recent part carries the newest messages that fit", async () => {
  record("long", LONG);
  smallWindow();
  const estimate = (await (await desk.api("/api/imports/records/long/continue?model=fake")).json()) as { tokens: number; budget: number; fits: boolean };
  expect(estimate).toMatchObject({ budget: 4_000, fits: false });
  expect(estimate.tokens).toBeGreaterThan(8_000);

  const whole = await continueRecord("long", {});
  expect(whole.status).toBe(409);
  expect(await whole.text()).toContain("too long to carry whole");
  expect(desk.db.query("SELECT COUNT(*) AS n FROM threads").get()).toEqual({ n: 1 });

  const res = await continueRecord("long", { how: "recent" });
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  const note = (threadEvents(desk.db, id)[1]!.data as EventData["msg.system"]).text;
  expect(note).toMatch(/\n\nThe first \d+ messages, 2026-03-01 to 2026-03-\d\d, are in the imported record and not carried here\.\n\n\[/);
  expect(note).toContain("message 29 ");
  expect(note).not.toContain("message 0 ");
  expect(note.length).toBeLessThan(14_000 + 200);
  expect(created(id).continues).toMatchObject({ record: "long", how: "recent", through: messagesOf("long").at(-1)!.id });
});

test("a record that fits says so", async () => {
  record("rec", SHORT);
  const res = await desk.api("/api/imports/records/rec/continue");
  expect(await res.json()).toMatchObject({ model: "fake", provider: "anthropic", budget: 150_000, fits: true });
});

test("the owner's folder is the new chat's workspace; one desk can't use is refused", async () => {
  record("rec", SHORT);
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-continue-ws-")));
  const { id } = (await (await continueRecord("rec", { workspace: folder })).json()) as { id: string };
  expect(created(id).workspace).toBe(folder);
  const missing = await continueRecord("rec", { workspace: join(folder, "gone"), clientId: "c-2" });
  expect(missing.status).toBe(400);
});

test("only a finished, shown record can be continued, with a body desk acts on", async () => {
  record("rec", SHORT);
  record("unfinished", SHORT, { complete: false });
  const chat = (await (await desk.api("/api/threads", {})).json()) as { id: string };
  expect((await continueRecord("nothing", {})).status).toBe(404);
  expect((await continueRecord(chat.id, {})).status).toBe(404);
  expect((await continueRecord("unfinished", {})).status).toBe(404);
  expect((await continueRecord("rec", { since: "2026" })).status).toBe(400);
  expect((await continueRecord("rec", { how: "everything" })).status).toBe(400);
  expect((await continueRecord("rec", { text: "" })).status).toBe(400);

  expect((await desk.api("/api/imports/batches/batch-1/hide", { hidden: true })).status).toBe(200);
  const hidden = await continueRecord("rec", {});
  expect(hidden.status).toBe(409);
  expect(await hidden.text()).toContain("Restore it");
  expect(desk.started).toEqual([]);
});

test("continuing needs a session", async () => {
  desk.stop();
  desk = startDesk({ signedIn: false });
  record("rec", SHORT);
  expect((await continueRecord("rec", {})).status).toBe(401);
  expect((await desk.api("/api/imports/records/rec/continue")).status).toBe(401);
});

test("a message redacted in the record isn't carried by a chat continued afterwards", async () => {
  const secret = "the walrus password";
  record("rec", [{ kind: "message", role: "user", text: secret }, ...SHORT]);
  const target: StoredEvent = messagesOf("rec")[0]!;
  expect((await desk.api("/api/threads/rec/redact", { eventId: target.id, reason: "test" })).status).toBe(200);
  const { id } = (await (await continueRecord("rec", {})).json()) as { id: string };
  const raw = JSON.stringify(threadEvents(desk.db, id));
  expect(raw).not.toContain(secret);
  expect(raw).toContain("[redacted]");
});
