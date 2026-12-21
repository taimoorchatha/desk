// GET /api/threads/:id/observations (docs/spec/observational-memory.md,
// decisions 8 and 11): the log as text, how far behind the observer is, its
// failures, and what may quote a message about to be redacted.
import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { branchView } from "../../src/branches/view.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { StoredEvent } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
const text = (value: string) => [{ type: "text" as const, text: value, citations: null }];

function start(options: Parameters<typeof startDesk>[0] = {}) {
  desk = startDesk(options);
  const append = (type: string, data: unknown, parent?: string): StoredEvent => appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type, data, parent });
  append("thread.created", { title: "T", model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace, tools: [] });
  // A question and its answer, whose request was `input` tokens; returns the question, a request end.
  function exchange(question: string, input: number): StoredEvent {
    const asked = append("msg.user", { text: question, clientId: question });
    append("msg.assistant", { executionId: "e1", model: "fake", content: text(`answer to ${question}`), stopReason: "end_turn", usage: { ...usage, input } }, asked.id);
    return asked;
  }
  const observe = (from: string | null, through: string, lines: string) => append("om.observed", { from, through, model: "fake", content: text(lines), usage, tokens: 100 });
  return { append, exchange, observe };
}

const get = async (path: string) => {
  const res = await desk.api(path);
  return { status: res.status, body: res.ok ? await res.json() : await res.text() };
};

test("it answers the log as plain text, its size, and how far the observer is behind", async () => {
  const chat = start();
  chat.append("compaction.chat_set", { flavour: "observational" });
  const one = chat.exchange("one", 1000);
  chat.exchange("two", 4000);
  chat.observe(null, one.id, "Date: 2026-12-19\n- (14:03) [high] Asked one.\n- (14:04) [done] Answered.\nCurrent task: two.");

  const { status, body } = await get("/api/threads/t1/observations");

  expect(status).toBe(200);
  expect(body.on).toBe(true);
  expect(body.text).toBe("Date: 2026-12-19\n- (14:03) [high] Asked one.\n- (14:04) [done] Answered.\nCurrent task: two.");
  expect(body.observations).toBe(2);
  expect(body.tokens).toBe(Math.ceil(body.text.length / 3.5));
  // From the pass's end (a 1,000-token request) to the newest (4,000).
  expect(body.unobserved).toBe(3000);
  expect(body.condenseAt).toBe(60_000);
  expect(body.failures).toEqual([]);
  expect(body.failing).toBeUndefined();
});

test("a secret a pass copied never reaches the page", async () => {
  const chat = start();
  const one = chat.exchange("one", 1000);
  chat.observe(null, one.id, "- (14:03) [medium] The key is AKIAIOSFODNN7EXAMPLE.");

  const { body } = await get("/api/threads/t1/observations");

  expect(body.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(body.text).toContain("[secret removed:");
});

test("on follows the chat's own choice, else settings.json's default, and condenseAt the settings", async () => {
  start();
  expect((await get("/api/threads/t1/observations")).body.on).toBe(false);

  writeFileSync(desk.deps.settingsFile, JSON.stringify({ compaction: { flavour: "observational" }, observational: { condenseAt: 30_000 } }));
  const byDefault = (await get("/api/threads/t1/observations")).body;
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "compaction.chat_set", data: { flavour: "summary" } });
  const chatSaysNo = (await get("/api/threads/t1/observations")).body;

  expect([byDefault.on, byDefault.condenseAt]).toEqual([true, 30_000]);
  expect(chatSaysNo.on).toBe(false);
});

test("on is false for a chat that chose observational memory while the observe package is off", async () => {
  const chat = start();
  chat.append("compaction.chat_set", { flavour: "observational" });
  writeFileSync(desk.deps.settingsFile, JSON.stringify({ disabledPackages: ["observe"] }));

  expect((await get("/api/threads/t1/observations")).body.on).toBe(false);
});

test("it lists the failures since the newest pass, and says why passes are paused after three", async () => {
  const chat = start();
  const one = chat.exchange("one", 1000);
  chat.append("om.failed", { what: "observe", reason: "old trouble" });
  chat.observe(null, one.id, "- (14:03) [medium] One.");
  chat.append("om.failed", { what: "observe", reason: "timed out" });
  chat.append("om.failed", { what: "reflect", reason: "too long" });
  const twoFailures = (await get("/api/threads/t1/observations")).body;
  chat.append("om.failed", { what: "observe", reason: "timed out" });
  chat.append("om.failed", { what: "observe", reason: "the model is overloaded" });

  const paused = (await get("/api/threads/t1/observations")).body;

  expect(twoFailures.failures).toEqual([
    { what: "observe", reason: "timed out" },
    { what: "reflect", reason: "too long" },
  ]);
  expect(twoFailures.failing).toBeUndefined();
  expect(paused.failures).toHaveLength(4);
  expect(paused.failing).toBe("the model is overloaded");
});

test("?event= names the passes whose range holds it, the reflections on them and the condensed text", async () => {
  const chat = start();
  const one = chat.exchange("one", 1000);
  const two = chat.exchange("two", 2000);
  const three = chat.exchange("three", 3000);
  const first = chat.observe(null, one.id, "- (14:03) [high] One.");
  const second = chat.observe(one.id, two.id, "- (14:05) [medium] Two.");
  const reflection = chat.append("om.reflected", { through: second.id, model: "fake", content: text("- (14:05) [high] Both."), usage });
  const compaction = chat.append("context.compacted", { how: "desk", by: "auto", through: two.id, model: "fake", content: text("notes"), stopReason: "end_turn", usage, tokens: { before: 2000, after: 10 }, flavour: "observational" });

  const quotingTwo = (await get(`/api/threads/t1/observations?event=${two.id}`)).body.quoting;
  const quotingOne = (await get(`/api/threads/t1/observations?event=${one.id}`)).body.quoting;
  const quotingThree = (await get(`/api/threads/t1/observations?event=${three.id}`)).body.quoting;

  const named = (events: { id: string }[]) => events.map((event) => event.id);
  expect(named(quotingTwo)).toEqual([second.id, reflection.id, compaction.id]);
  expect(named(quotingOne)).toEqual([first.id, reflection.id, compaction.id]);
  expect(quotingTwo[0]).toEqual({ id: second.id, thread: "t1", type: "om.observed" });
  // Nothing has observed or condensed the newest exchange yet.
  expect(quotingThree).toEqual([]);
});

test("?event= leaves out what is already redacted, and finds a tool's command by its result", async () => {
  const chat = start();
  const asked = chat.append("msg.user", { text: "run it", clientId: "run" });
  chat.append("msg.assistant", { executionId: "e1", model: "fake", content: [{ type: "tool_use", id: "c1", name: "run_command", input: {}, caller: { type: "direct" } }], stopReason: "tool_use", usage }, asked.id);
  const started = chat.append("tool.started", { executionId: "e1", callId: "c1", name: "run_command", input: {}, title: "ls", kind: "execute" });
  const result = chat.append("tool.ended", { executionId: "e1", callId: "c1", status: "completed", output: "a b", ms: 1 });
  chat.append("msg.assistant", { executionId: "e1", model: "fake", content: text("done"), stopReason: "end_turn", usage: { ...usage, input: 200 } }, result.id);
  const pass = chat.observe(null, result.id, "- (14:03) [medium] Ran ls.");
  const redactedPass = chat.observe(null, result.id, "- (14:03) [medium] Ran ls again.");
  chat.append("event.redacted", { target: redactedPass.id, reason: "test" });

  const { body } = await get(`/api/threads/t1/observations?event=${started.id}`);

  expect(body.quoting.map((event: { id: string }) => event.id)).toEqual([pass.id]);
});

// An OM chat condenses about every 48k tokens, so an older condense point can
// cover the message too, and takes over once the newer one is redacted.
test("?event= names every condense point that covers it, so Yes leaves no condensed copy in the next request", async () => {
  const chat = start();
  const secret = "hunter2-SECRET-xyz";
  const one = chat.exchange(`my key is ${secret}`, 1000);
  chat.exchange("two", 2000);
  const compacted = (through: string, notes: string) => chat.append("context.compacted", { how: "desk", by: "auto", through, model: "fake", content: text(notes), stopReason: "end_turn", usage, tokens: { before: 2000, after: 10 }, flavour: "observational" });
  const older = compacted(one.id, `- (14:03) [high] The key is ${secret}.`);
  const undone = compacted(one.id, `- (14:03) [high] Key ${secret}.`);
  chat.append("context.compaction_undone", { compaction: undone.id });
  const three = chat.exchange("three", 3000);
  const newer = compacted(three.id, `- (14:03) [high] The key is ${secret}.\n- (14:10) [medium] Three.`);
  const newest = compacted(chat.exchange("four", 4000).id, "- (14:20) [low] Four.");

  const quoting = (await get(`/api/threads/t1/observations?event=${one.id}`)).body.quoting as { id: string; thread: string }[];
  for (const each of [...quoting, { id: one.id, thread: "t1" }]) expect((await desk.api(`/api/threads/${each.thread}/redact`, { eventId: each.id, reason: "leak" })).status).toBe(200);
  const request = JSON.stringify(buildRequest(branchView((id) => threadEvents(desk.db, id), "t1"), { maxTokens: 1000 }));

  // Each condensed text quotes the message in its (14:03) line; the reply that
  // answered it echoes the question, so the secret alone doesn't tell.
  expect(request).not.toContain("(14:03)");
  // The undone one is named too: its divider still shows its text.
  expect(quoting.map((each) => each.id).sort()).toEqual([older.id, undone.id, newer.id, newest.id].sort());
});

// The card redacts the message in every branch that holds it, so each of
// them is asked: a parent's pass stored after the fork, or one whose end a
// branch cut, is in no view but the parent's, and a branch's own pass in no
// view but the branch's.
test("?event= names what may quote it in every branch that holds it", async () => {
  const chat = start();
  const one = chat.exchange("one", 1000);
  const two = chat.exchange("two", 2000);
  const three = chat.exchange("three", 3000);
  const branchAt = async (clientId: string, at: string, how: string) => ((await (await desk.api("/api/threads/t1/branch", { clientId, at, how })).json()) as { thread: string }).thread;
  const after = await branchAt("f1", two.id, "after");
  const edit = await branchAt("f2", two.id, "edit");
  const parentPass = chat.observe(null, three.id, "- (14:03) [high] One.");
  const branchPass = appendEvent(desk.db, "node-test", desk.deps.clock, { thread: after, type: "om.observed", data: { from: null, through: two.id, model: "fake", content: text("- (14:03) [high] One, in the branch."), usage, tokens: 100 } });

  const named = async (tab: string) => ((await get(`/api/threads/${tab}/observations?event=${one.id}`)).body.quoting as { id: string; thread: string }[]).map((each) => [each.id, each.thread]);

  const both = [[parentPass.id, "t1"], [branchPass.id, after]];
  expect((await named(after)).sort()).toEqual(both.sort());
  expect((await named("t1")).sort()).toEqual(both.sort());
  expect((await named(edit)).sort()).toEqual(both.sort());
});

test("an unknown chat or event is a 404, and a signed-out request is refused", async () => {
  start();
  expect((await get("/api/threads/nope/observations")).status).toBe(404);
  expect((await get("/api/threads/t1/observations?event=nope")).status).toBe(404);
  desk.stop();
  start({ signedIn: false });

  const res = await desk.api("/api/threads/t1/observations");

  expect(res.ok).toBe(false);
});
