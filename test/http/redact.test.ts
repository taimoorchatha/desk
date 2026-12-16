import { afterEach, beforeEach, expect, test } from "bun:test";
import { buildRequest } from "../../src/loop/request.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { StoredEvent } from "../../src/types.ts";
import { startDesk } from "./server.ts";

const SECRET = "sk-test-123";
let desk: ReturnType<typeof startDesk>;
let thread: string;

beforeEach(async () => {
  desk = startDesk();
  const res = await desk.api("/api/threads", {});
  thread = ((await res.json()) as { id: string }).id;
});

afterEach(() => {
  desk.stop();
});

function append(type: string, data: unknown, parent?: string): StoredEvent {
  return appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data, parent });
}

// A step whose command and output both carry the secret, then a plain answer.
function leakyStep() {
  const user = append("msg.user", { text: "print it", clientId: "c1" });
  append("execution.started", { executionId: "e1" });
  const input = { command: `echo ${SECRET}` };
  const call = { type: "tool_use", id: "toolu_1", name: "run_command", input, caller: { type: "direct" } };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const turn = { executionId: "e1", model: "fake", content: [call], stopReason: "tool_use", usage };
  const reply = append("msg.assistant", turn, user.id);
  const started = append("tool.started", { executionId: "e1", callId: "toolu_1", name: "run_command", input, title: input.command, kind: "execute" });
  const display = { type: "command", command: input.command, exitCode: 0, stdout: SECRET, stderr: "" };
  const ended = append("tool.ended", { executionId: "e1", callId: "toolu_1", status: "completed", output: SECRET, ms: 3, display });
  const answer = { ...turn, content: [{ type: "text", text: "Printed it.", citations: null }], stopReason: "end_turn" };
  append("msg.assistant", answer, ended.id);
  append("execution.ended", { executionId: "e1", outcome: "done" });
  return { user, reply, started, ended };
}

function postRedact(body: unknown, id = thread): Promise<Response> {
  return desk.api(`/api/threads/${id}/redact`, body);
}

test("redacting a tool call and its output leaves the secret nowhere in the log or the next request", async () => {
  const { started, ended } = leakyStep();
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));

  for (const target of [started, ended]) {
    const res = await postRedact({ eventId: target.id, reason: "leaked key" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  }

  expect(published).toEqual(["event.redacted", "event.redacted"]);
  const log = await (await desk.api("/api/log")).text();
  expect(log).toContain("[redacted]");
  expect(log).not.toContain(SECRET);
  const request = buildRequest(threadEvents(desk.db, thread), { maxTokens: 1000 });
  expect(JSON.stringify(request)).not.toContain(SECRET);

  // Pairing still holds: the tool_use keeps its id, and its result follows.
  const [, call, result] = request.messages.map((message) => (message.content as any[])[0]);
  expect(call).toMatchObject({ type: "tool_use", id: "toolu_1", name: "run_command", input: {} });
  expect(result).toEqual({ type: "tool_result", tool_use_id: "toolu_1", content: "[redacted]" });
});

test("a redaction while the thread runs is a 409 and changes nothing", async () => {
  const { user } = leakyStep();
  desk.running.add(thread);

  expect((await postRedact({ eventId: user.id, reason: "x" })).status).toBe(409);
  expect(threadEvents(desk.db, thread).find((event) => event.id === user.id)!.data).toMatchObject({ text: "print it" });
  expect(threadEvents(desk.db, thread).some((event) => event.type === "event.redacted")).toBe(false);
});

test("an unknown thread or event is a 404, and so is an event from another thread", async () => {
  const { user } = leakyStep();
  const other = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;

  expect((await postRedact({ eventId: user.id, reason: "x" }, "no-such-thread")).status).toBe(404);
  expect((await postRedact({ eventId: "no-such-event", reason: "x" })).status).toBe(404);
  expect((await postRedact({ eventId: user.id, reason: "x" }, other)).status).toBe(404);
});

test("a bad body or an event type that can't be redacted is a 400", async () => {
  const created = threadEvents(desk.db, thread)[0]!;

  expect((await postRedact({ reason: "x" })).status).toBe(400);
  expect((await postRedact({ eventId: created.id, reason: "x" })).status).toBe(400);
  expect(threadEvents(desk.db, thread).some((event) => event.type === "event.redacted")).toBe(false);
});

// The rename field starts from the automatic title, so an owner's rename can
// carry the secret the first message leaked.
test("redacting an owner's rename blanks it and every title before it, but not later ones", async () => {
  const renamed = () => threadEvents(desk.db, thread).filter((event) => event.type === "thread.renamed");
  await desk.api(`/api/threads/${thread}/messages`, { text: `my key is ${SECRET}`, clientId: "c1" });
  await desk.api(`/api/threads/${thread}/rename`, { title: `my key is ${SECRET} (work)` });
  const ownerRename = renamed()[1]!;

  expect((await postRedact({ eventId: ownerRename.id, reason: "leak" })).status).toBe(200);
  const titles = renamed().map((event) => event.data);
  expect(titles).toEqual([{ title: "[redacted]", auto: true }, { title: "[redacted]" }]);
  expect(JSON.stringify(titles)).not.toContain(SECRET);
  const listed = (await (await desk.api("/api/threads")).json()) as { id: string; title: string }[];
  expect(listed.find((each) => each.id === thread)?.title).toBe("[redacted]");

  await desk.api(`/api/threads/${thread}/rename`, { title: "Clean" });
  expect((await postRedact({ eventId: ownerRename.id, reason: "again" })).status).toBe(200);
  expect(renamed().at(-1)!.data).toEqual({ title: "Clean" });
});
