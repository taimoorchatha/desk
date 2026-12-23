// "Continue from here" on one message of an imported record (#117): the new
// chat carries the record up to that point, with the owner's edited text as
// its next message.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatItem, createdEvent, messageEvents } from "../../src/import/events.ts";
import { transcript, transcriptTokens } from "../../src/import/transcript.ts";
import { buildRequest } from "../../src/loop/request.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-continue-here-")));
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

// Twelve messages: a note, then the owner and the assistant in turn, so the
// 10th (index 9) is the owner's fifth question.
const ITEMS: ChatItem[] = [
  { kind: "message", role: "system", text: "You are Codex." },
  ...Array.from({ length: 11 }, (_, n): ChatItem => ({ kind: "message", role: n % 2 === 0 ? "user" : "assistant", text: n % 2 === 0 ? `question ${n / 2 + 1}` : `answer ${(n + 1) / 2}` })),
];
const FACTS = { title: "Fix the upload test", source: "codex", cwd: "/work/api" };

function record(thread: string, items = ITEMS): void {
  const chat = { source: "codex", id: `codex-${thread}`, title: FACTS.title, cwd: FACTS.cwd, items, skipped: {} };
  for (const input of [createdEvent(chat, thread, "batch-1"), ...messageEvents(chat, thread)]) appendEvent(desk.db, desk.deps.node, desk.deps.clock, input);
}

const messagesOf = (thread: string) => eventsOfTypes(desk.db, ["import.message"], thread);
const createdOf = (thread: string) => threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"];
const continueFrom = (at: string, text = "question 5, asked better") =>
  desk.api("/api/imports/records/rec/continue", { how: "whole", text, clientId: crypto.randomUUID(), at });

test("Continue from here on the 10th message starts a chat that knows messages 1 to 9 and the edit", async () => {
  record("rec");
  const messages = messagesOf("rec");
  expect((messages[9]!.data as EventData["import.message"]).text).toBe("question 5");
  const res = await continueFrom(messages[9]!.id);
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  expect(createdOf(id).continues).toEqual({ record: "rec", through: messages[8]!.id, how: "whole" });
  const note = transcript(FACTS, messages.slice(0, 9)).text;
  expect(buildRequest(threadEvents(desk.db, id), { maxTokens: 1000 }).messages[0]!.content).toEqual([
    { type: "text", text: "question 5, asked better" },
    { type: "text", text: note },
  ]);
  expect(note).toContain("answer 4");
  expect(note).not.toContain("question 5");
  expect(desk.started).toEqual([id]);
});

test("Continue from here on a reply carries the record through it", async () => {
  record("rec");
  const messages = messagesOf("rec");
  const { id } = (await (await continueFrom(messages[4]!.id, "and then?")).json()) as { id: string };
  expect(createdOf(id).continues!.through).toBe(messages[4]!.id);
  const note = threadEvents(desk.db, id).find((event) => event.type === "msg.system")!.data as EventData["msg.system"];
  expect(note.text).toBe(transcript(FACTS, messages.slice(0, 5)).text);
});

test("the estimate counts only what the cut carries", async () => {
  record("rec");
  const messages = messagesOf("rec");
  const estimate = await (await desk.api(`/api/imports/records/rec/continue?at=${messages[9]!.id}`)).json();
  expect(estimate.tokens).toBe(transcriptTokens(FACTS, messages.slice(0, 9)));
  const whole = await (await desk.api("/api/imports/records/rec/continue")).json();
  expect(whole.tokens).toBeGreaterThan(estimate.tokens);
});

test("an unknown message, or the owner's first with nothing before it, is refused, and nothing is written", async () => {
  record("rec", ITEMS.slice(1));
  const first = messagesOf("rec")[0]!;
  expect((await continueFrom("nope")).status).toBe(404);
  const res = await continueFrom(first.id);
  expect([res.status, await res.text()]).toEqual([409, "Nothing comes before this chat's first message. Start a new chat instead."]);
  expect(desk.started).toEqual([]);
  // Its first reply has itself and the question before it to carry.
  expect((await continueFrom(messagesOf("rec")[1]!.id)).status).toBe(200);
});

// The edit box has the composer's effort picker too.
test("the estimate gives the model's effort and levels, and the new chat starts at the effort picked", async () => {
  record("rec");
  const estimate = await (await desk.api("/api/imports/records/rec/continue?model=fake")).json();
  expect(estimate).toMatchObject({ model: "fake", effort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"] });
  const res = await desk.api("/api/imports/records/rec/continue", { how: "whole", text: "go on", clientId: "c-1", model: "fake", effort: "low" });
  const { id } = (await res.json()) as { id: string };
  expect(createdOf(id).effort).toBe("low");
  const refused = await desk.api("/api/imports/records/rec/continue", { how: "whole", text: "go on", clientId: "c-2", model: "fake", effort: "turbo" });
  expect(refused.status).toBe(400);
});

test("summarizing a cut, then continuing from that summary, carries nothing after the cut", async () => {
  record("rec");
  const messages = messagesOf("rec");
  // Continue from here on the owner's 5th question: the cut is messages 1 to 9.
  const at = messages[9]!.id;
  const made = await desk.api("/api/imports/records/rec/continue", { how: "summarize", clientId: "s1", at });
  const { id: summaryChat } = (await made.json()) as { id: string };
  expect(createdOf(summaryChat).continues).toMatchObject({ through: messages[8]!.id, at });
  // The summary chat's reply, as the reply loop writes it.
  const add = (type: string, data: unknown) => appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: summaryChat, type, data });
  add("execution.started", { executionId: "x" });
  add("msg.assistant", { executionId: "x", model: "fake", content: [{ type: "text", text: "SUMMARY of questions 1-4" }], stopReason: "end_turn", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  add("execution.ended", { executionId: "x", outcome: "done" });

  // "Continue from this summary" posts no `at`: the summary chat holds the cut.
  const res = await desk.api("/api/imports/records/rec/continue", { how: "summary", summary: summaryChat, text: "question 5, asked better", clientId: "c1" });
  const { id } = (await res.json()) as { id: string };
  expect(createdOf(id).continues!.through).toBe(messages[8]!.id);
  const note = (threadEvents(desk.db, id).find((event) => event.type === "msg.system")!.data as EventData["msg.system"]).text;
  expect(note).toContain("SUMMARY of questions 1-4");
  expect(note).toContain("answer 4");
  expect(note).not.toContain("question 5");
  expect(note).not.toContain("answer 5");
});

test("Continue from here on a call, or on one of two parallel results, carries every carried call's result", async () => {
  const items: ChatItem[] = [
    { kind: "message", role: "user", text: "run the tests" },
    { kind: "call", id: "call-1", name: "shell", input: "bun test" },
    { kind: "call", id: "call-2", name: "shell", input: "bun run typecheck" },
    { kind: "result", call: "call-1", status: "error", output: "3 failed: upload.test.ts" },
    { kind: "result", call: "call-2", status: "completed", output: "no type errors" },
    { kind: "message", role: "assistant", text: "Three fail." },
  ];
  record("rec", items);
  const messages = messagesOf("rec");
  const noteOf = async (at: string) => {
    const { id } = (await (await continueFrom(at, "what failed?")).json()) as { id: string };
    return (threadEvents(desk.db, id).find((event) => event.type === "msg.system")!.data as EventData["msg.system"]).text;
  };
  for (const at of [messages[1]!.id, messages[3]!.id]) {
    const note = await noteOf(at);
    expect(note).toContain("3 failed: upload.test.ts");
    expect(note).toContain("no type errors");
    expect(note).not.toContain("Three fail.");
  }
});
