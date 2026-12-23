// A branch's view, built from the corpus's real requests: a branch forked
// where a request ended sends that request's bytes, and it inherits nothing
// that is still open, a dropped reply's step, or a chat's own business.
import { beforeAll, expect, test } from "bun:test";
import { isBefore, threadOrder } from "../../src/loop/order.ts";
import { buildRequest, conversationOrder } from "../../src/loop/request.ts";
import { type ObservationLog, observationLog } from "../../src/observe/log.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import type { StoredEvent } from "../../src/types.ts";
import { forkPrefix } from "../../src/branches/view.ts";
import { buildCorpus, type Corpus, fork, MAX_TOKENS, viewOf } from "./corpus.ts";

let corpus: Corpus;
beforeAll(async () => {
  corpus = await buildCorpus();
});

const typesOf = (view: StoredEvent[]) => view.map((event) => event.type);
const byCursor = (c: Corpus, cursor: number) => c.log.find((event) => event.cursor === cursor)!;

test("a branch forked where a request ended sends that request's bytes", () => {
  for (const { request, log } of corpus.sent) {
    const last = conversationOrder(log).at(-1)!;
    const view = viewOf(corpus, fork(corpus, { after: last.id, through: log.at(-1)!.id }), log);
    expect(buildRequest(view, { maxTokens: MAX_TOKENS })).toEqual(request);
    // Already in thread order, so the builder sorts nothing.
    expect(threadOrder(view)).toBe(view);
  }
});

test("a branch of a branch reads through both", () => {
  const log = corpus.log;
  const first = fork(corpus, { after: conversationOrder(log).at(-1)!.id, through: log.at(-1)!.id });
  appendEvent(corpus.db, "node-a", corpus.clock, { thread: first, type: "msg.user", data: { text: "in the branch", clientId: "c1" } });
  const firstView = viewOf(corpus, first, log);
  const second = fork(corpus, { from: first, after: conversationOrder(firstView).at(-1)!.id, through: firstView.at(-1)!.id });
  const secondView = viewOf(corpus, second, log);
  expect(buildRequest(secondView, { maxTokens: MAX_TOKENS })).toEqual(buildRequest(firstView, { maxTokens: MAX_TOKENS }));
  expect(buildRequest(secondView, { maxTokens: MAX_TOKENS }).messages.at(-1)!.content).toContainEqual({ type: "text", text: "in the branch" });
});

test("a reply the branch drops takes its whole step with it, but the owner's rules stay", () => {
  const firstMessage = byCursor(corpus, 2);
  // Reads the whole first step, but keeps only the first message.
  const log = corpus.sent[1]!.log;
  const view = viewOf(corpus, fork(corpus, { after: firstMessage.id, through: log.at(-1)!.id }), log);
  expect(typesOf(view)).toEqual(["msg.user", "perm.rule", "thread.created"]);
});

test("nothing still open comes along", () => {
  const ask = corpus.log.find((event) => event.type === "perm.asked")!;
  const reply = byCursor(corpus, 5);
  // Read up to the ask, before its answer and before the execution ended.
  const view = viewOf(corpus, fork(corpus, { after: reply.id, through: ask.id }), corpus.log);
  expect(typesOf(view)).toContain("msg.assistant");
  expect(typesOf(view)).toContain("checkpoint.created");
  expect(typesOf(view)).not.toContain("perm.asked");
  expect(typesOf(view)).not.toContain("execution.started");
});

test("a chat's own business and unknown types aren't inherited", () => {
  const log = corpus.log;
  const view = viewOf(corpus, fork(corpus, { after: conversationOrder(log).at(-1)!.id, through: log.at(-1)!.id }), log);
  const notInherited = ["thread.renamed", "file.claimed", "peers.muted", "package.thing", "peer.pending"];
  for (const type of notInherited) expect(typesOf(view)).not.toContain(type);
  expect(typesOf(view).filter((type) => type === "thread.created")).toHaveLength(1);
  expect(typesOf(view)).toEqual(expect.arrayContaining(["event.redacted", "thread.workspace_changed", "perm.rule"]));
});

test("a branch of an agent chat keeps the agent's choices and the owner's picks, but not the agent's session", () => {
  const event = (cursor: number, type: string, data: unknown): StoredEvent => ({ id: `a${cursor}`, origin: "n", originSeq: cursor, thread: "a", type, v: 1, at: `${String(cursor).padStart(13, "0")}-000000`, epoch: 0, data, cursor });
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const log = [
    event(1, "msg.user", { text: "hi", clientId: "c" }),
    event(2, "agent.session", { agent: "kiro", sessionId: "s", cwd: "/w" }),
    event(3, "agent.options", { agent: "kiro", options: [] }),
    event(4, "agent.option_set", { configId: "model", value: "fast" }),
    event(5, "msg.assistant", { executionId: "e", provider: "kiro", model: "kiro", content: [{ type: "text", text: "yo" }], stopReason: "end_turn", usage }),
  ];
  expect(typesOf(forkPrefix(log, "a5", "a5"))).toEqual(["msg.user", "agent.options", "agent.option_set", "msg.assistant"]);
});

test("a branch of an agent chat keeps the agent's tool calls of the text runs it keeps, and its turn's checkpoint", () => {
  const event = (cursor: number, type: string, data: unknown, parent?: string): StoredEvent => ({ id: `a${cursor}`, origin: "n", originSeq: cursor, thread: "a", type, v: 1, at: `${String(cursor).padStart(13, "0")}-000000`, epoch: 0, data, cursor, ...(parent ? { parent } : {}) });
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const text = (text: string) => ({ executionId: "x", provider: "kiro", model: "kiro", content: [{ type: "text", text }], stopReason: null, usage });
  const call = (n: number) => ({ executionId: "x", callId: `x:${n}`, name: "kiro:edit", title: `edit ${n}`, kind: "edit", input: {} });
  const ended = (n: number) => ({ executionId: "x", callId: `x:${n}`, status: "completed", output: "ok", ms: 0 });
  const log = [
    event(1, "msg.user", { text: "go", clientId: "c" }),
    event(2, "execution.started", { executionId: "x" }),
    event(3, "checkpoint.created", { executionId: "x", step: 1, commit: "c", workspace: "/w" }),
    event(4, "tool.started", call(1)),
    event(5, "tool.ended", ended(1)),
    event(6, "msg.assistant", text("first"), "a1"),
    event(7, "tool.started", call(2)),
    event(8, "tool.ended", ended(2)),
    event(9, "msg.assistant", text("second"), "a6"),
    event(10, "tool.started", call(3)),
    event(11, "tool.ended", ended(3)),
    event(12, "execution.ended", { executionId: "x", outcome: "done" }),
    event(13, "msg.user", { text: "next", clientId: "d" }),
  ];
  const ids = (view: StoredEvent[]) => view.map((each) => each.id);
  // Cut after the first text run: the call before it stays, the later ones go.
  expect(ids(forkPrefix(log, "a6", "a6"))).toEqual(["a1", "a3", "a4", "a5", "a6"]);
  // The whole turn: every call, the last one after its last text run too.
  expect(ids(forkPrefix(log, "a9", "a13"))).toEqual(["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10", "a11", "a12"]);
  // Before the turn: none of its steps, as a model chat's execution bounds stay.
  expect(ids(forkPrefix(log, "a1", "a13"))).toEqual(["a1", "a2", "a12"]);
});

test("a later redaction reaches a branch that kept its target, at its own place", async () => {
  const c = await buildCorpus();
  const next = c.log.find((event) => event.type === "msg.user" && (event.data as { text: string }).text === "next")!;
  const last = c.log.findLast((event) => event.type === "msg.user")!;
  const branch = fork(c, { after: next.id, through: next.id });
  appendEvent(c.db, "node-a", c.clock, { thread: branch, type: "msg.user", data: { text: "in the branch", clientId: "c1" } });
  const kept = redact(c.db, "node-a", c.clock, next, "a secret")[0]!;
  const notKept = redact(c.db, "node-a", c.clock, last, "another")[0]!;

  const view = viewOf(c, branch);
  expect(view.at(-1)!.id).toBe(kept.id);
  expect(view.some((event) => event.id === notKept.id)).toBe(false);
  expect(view.find((event) => event.id === next.id)!.data).toMatchObject({ text: "[redacted]" });
  expect(threadOrder(view)).toBe(view);
  expect(view.every((event, i) => i === 0 || isBefore(view[i - 1]!, event))).toBe(true);
});

test("a branch after a compaction stays compacted, but never inherits a prepared summary", async () => {
  const c = await buildCorpus();
  const add = (type: string, data: unknown) => appendEvent(c.db, "node-a", c.clock, { thread: "t1", type, data });
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const summary = [{ type: "text", text: "a summary", citations: null }];
  const first = c.log.find((event) => event.type === "msg.user")!;
  const prepared = add("context.prepared", { through: first.id, how: "desk", model: "m", content: summary, stopReason: "end_turn", usage, tokens: { before: 9, after: 3 } });
  const compacted = add("context.compacted", { how: "desk", by: "owner", through: first.id, model: "m", content: summary, stopReason: "end_turn", usage, tokens: { before: 9, after: 3 } });
  const failed = add("context.compaction_failed", { by: "auto", model: "m", reason: "cut off" });
  const undone = add("context.compaction_undone", { compaction: compacted.id });
  const chatSet = add("compaction.chat_set", { auto: false });

  const parent = threadEvents(c.db, "t1");
  const branch = fork(c, { after: conversationOrder(c.log).at(-1)!.id, through: chatSet.id });
  const ids = viewOf(c, branch, parent).map((event) => event.id);
  expect(ids).toEqual(expect.arrayContaining([compacted.id, failed.id, undone.id, chatSet.id]));
  expect(ids).not.toContain(prepared.id);
});

test("a branch inherits the chat's observations, and its log folds only the passes of what it kept", async () => {
  const c = await buildCorpus();
  const add = (type: string, data: unknown) => appendEvent(c.db, "node-a", c.clock, { thread: "t1", type, data });
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const notes = (text: string) => [{ type: "text", text: `Date: 2026-12-20\n- (12:00) [medium] ${text}`, citations: null }];
  const user = (text: string) => c.log.find((event) => event.type === "msg.user" && (event.data as { text: string }).text === text)!;
  const next = user("next");
  const later = user("after all that");
  const early = add("om.observed", { from: null, through: next.id, model: "m", content: notes("early"), usage, tokens: 9 });
  const late = add("om.observed", { from: next.id, through: later.id, model: "m", content: notes("late"), usage, tokens: 9 });
  const reflected = add("om.reflected", { through: early.id, model: "m", content: notes("tidied"), usage });
  const dismissed = add("om.suggestion_dismissed", { observed: early.id, line: 1 });

  const parent = threadEvents(c.db, "t1");
  const branch = fork(c, { after: next.id, through: dismissed.id });
  const view = viewOf(c, branch, parent);
  expect(view.map((event) => event.id)).toEqual(expect.arrayContaining([early.id, late.id, reflected.id, dismissed.id]));

  const ids = (log: ObservationLog) => [log.reflection?.id, ...log.passes.map((pass) => pass.id)];
  expect(ids(observationLog(parent))).toEqual([reflected.id, late.id]);
  expect(ids(observationLog(view))).toEqual([reflected.id]);
});
