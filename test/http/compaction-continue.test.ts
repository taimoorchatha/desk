// Continue in a new chat with a summary (docs/spec/compaction.md, decision 11):
// the route, on the real reply loop and the fake model.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTINUE_HEADER } from "../../src/compaction/continue.ts";
import { summaryPrompt } from "../../src/compaction/prompt.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { Llm, LlmRequest } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// Limits and permissions are read from desk's home: a temp one, never the owner's.
const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-continue-home-")));
  config.home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

let desk: ReturnType<typeof startDesk>;
let replies: ReturnType<typeof createReplies>;
// Every request the fake was sent, in order.
let sent: LlmRequest[] = [];
// While set, the fake waits for it before a summary.
let summaryGate: PromiseWithResolvers<void> | undefined;
// What the fake answers a summary request with.
let summaryTurn: () => { text: string; toolCalls?: { name: string; input: unknown }[] } = () => ({ text: "<summary>Two questions, both answered.</summary>" });
afterEach(() => {
  summaryGate?.resolve();
  summaryGate = undefined;
  sent = [];
  summaryTurn = () => ({ text: "<summary>Two questions, both answered.</summary>" });
  desk.stop();
});

const texts = (req: LlmRequest) => req.messages.flatMap((message) => (message.content as { text?: string }[]).flatMap((block) => (block.text ? [block.text] : [])));
const isSummary = (req: LlmRequest) => texts(req).at(-1)?.startsWith("Write a summary") ?? false;
const ofType = (thread: string, type: string): any[] => threadEvents(desk.db, thread).filter((event) => event.type === type);
const statusAndBody = async (res: Response) => [res.status, res.ok ? await res.json() : await res.text()];
const continueChat = (body: object = {}, thread = "t1") => desk.api(`/api/threads/${thread}/continue`, { clientId: crypto.randomUUID(), ...body });
const stop = () => fetch(`http://${desk.host}/api/threads/t1/compact`, { method: "DELETE", headers: { ...desk.headers, "content-type": "application/json" } });
async function until(check: () => boolean) {
  for (let i = 0; i < 2000 && !check(); i++) await Bun.sleep(2);
  if (!check()) throw new Error("timed out waiting");
}

function waitOrAbort(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")), { once: true });
    void gate.then(resolve);
  });
}

function loopDesk() {
  const fake = createFakeLlm((req) => (isSummary(req) ? summaryTurn() : { text: `answer ${req.messages.length}` }));
  const llm: Llm = {
    ...fake,
    async stream(req, onEvent, signal) {
      sent.push(req);
      if (isSummary(req) && summaryGate) await waitOrAbort(summaryGate.promise, signal);
      return fake.stream(req, onEvent, signal);
    },
  };
  desk = startDesk({
    replies: (core) => {
      replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, limits: () => DEFAULT_LIMITS });
      return replies;
    },
  });
  const created = { title: "Plans", model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace, tools: [] };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "thread.created", data: created });
}

async function say(text: string, thread = "t1"): Promise<void> {
  await desk.api(`/api/threads/${thread}/messages`, { text, clientId: `${thread}-${text}` });
  await until(() => !replies.isRunning(thread));
}

test("it stores the summary on the old chat, and a new chat that carries it after the owner's first message", async () => {
  loopDesk();
  await say("one");
  await say("two");
  const before = threadEvents(desk.db, "t1").length;

  const [status, answer] = await statusAndBody(await continueChat({ instructions: "keep the plan" }));

  expect(status).toBe(200);
  const old = threadEvents(desk.db, "t1");
  expect(old).toHaveLength(before + 1);
  const summarised = old.at(-1)!;
  const lastReply = ofType("t1", "msg.assistant").at(-1);
  expect(summarised.type).toBe("context.summarised");
  expect(summarised.data).toMatchObject({ through: lastReply.parent, model: "fake", stopReason: "end_turn", instructions: "keep the plan", continuedIn: answer.id });
  expect(answer).toEqual({ id: answer.id, summary: summarised.id });

  const [created] = ofType(answer.id, "thread.created");
  expect(created.data).toMatchObject({ title: "Plans (continued)", model: "fake", workspace: desk.deps.defaults.workspace, continuesChat: { thread: "t1", summary: summarised.id } });
  const [note] = ofType(answer.id, "msg.system");
  expect(note.data.text).toBe(`${CONTINUE_HEADER}\n\n[summary]\n  Two questions, both answered.\n\n[its last reply]\n  ${lastReply.data.content[0].text}`);
  expect(ofType(answer.id, "msg.user")).toHaveLength(0);

  // The summary went out on the request the old chat already sent, plus desk's prompt.
  const lastRequest = sent.filter((req) => !isSummary(req)).at(-1)!;
  const summaryRequest = sent.find(isSummary)!;
  expect(summaryRequest.messages.slice(0, -1)).toEqual(lastRequest.messages.slice(0, -1));
  expect(texts(summaryRequest).at(-1)).toBe(summaryPrompt("keep the plan"));

  await say("go on", answer.id);
  const first = sent.at(-1)!;
  expect(first.system).toBe(created.data.system);
  expect(first.messages).toHaveLength(1);
  expect(texts(first)).toEqual(["go on", note.data.text]);
});

test("the owner's picks name the new chat's title, folder and model", async () => {
  loopDesk();
  await say("one");
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-continue-ws-")));

  const { id } = await (await continueChat({ title: "Round two", workspace: folder, model: "other" })).json();

  const [created] = ofType(id, "thread.created");
  expect(created.data).toMatchObject({ title: "Round two", workspace: folder, model: "other" });
  // The summary itself is the old chat's, on its own model.
  expect(sent.find(isSummary)!.model).toBe("fake");
});

test("refusals say why in words and write nothing", async () => {
  loopDesk();
  expect(await statusAndBody(await continueChat())).toEqual([409, "Nothing to continue from yet: this chat has no reply."]);
  expect((await continueChat({}, "nope")).status).toBe(404);
  expect((await continueChat({ surprise: true })).status).toBe(400);

  const [created] = ofType("t1", "thread.created");
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "q1", type: "thread.created", data: { ...created.data, kind: "btw" } });
  expect(await statusAndBody(await continueChat({}, "q1"))).toEqual([409, "Side questions, imported records and agent chats can't be continued with a summary."]);

  await say("one");
  expect((await desk.api("/api/threads/t1/compact", { clientId: "c1" })).status).toBe(200);
  expect(await statusAndBody(await continueChat())).toEqual([409, "This chat was just compacted, so there is nothing new to summarise. Send a message here first."]);
  expect(ofType("t1", "context.summarised")).toHaveLength(0);
});

test("a summary that fails is a 502 in words, with nothing written", async () => {
  loopDesk();
  await say("one");
  summaryTurn = () => ({ text: "", toolCalls: [{ name: "read_file", input: { path: "a" } }] });

  expect(await statusAndBody(await continueChat())).toEqual([502, "Couldn't write the summary: the model called a tool instead of writing a summary."]);
  expect(ofType("t1", "context.summarised")).toHaveLength(0);
  expect(desk.db.query("SELECT count(*) AS n FROM threads").get()).toEqual({ n: 1 });
});

test("a retry with the same clientId gets the first chat, not a second", async () => {
  loopDesk();
  await say("one");
  const first = await (await continueChat({ clientId: "k1" })).json();
  expect(await (await continueChat({ clientId: "k1" })).json()).toEqual(first);
  expect(ofType("t1", "context.summarised")).toHaveLength(1);
});

test("while the summary is written the chat is held; Stop ends it with nothing written", async () => {
  loopDesk();
  await say("one");
  summaryGate = Promise.withResolvers();
  const running = continueChat();
  await until(() => sent.some(isSummary));

  expect(await statusAndBody(await desk.api("/api/threads/t1/compact", { clientId: "c1" }))).toEqual([409, "This chat is compacting. Try again when it ends."]);
  expect(await statusAndBody(await stop())).toEqual([200, { stopped: true }]);

  expect(await statusAndBody(await running)).toEqual([200, { outcome: "stopped" }]);
  expect(ofType("t1", "context.summarised")).toHaveLength(0);
  expect(replies.hold("t1")).toBe(true);
  replies.release("t1");
});

test("a secret the summary quotes can be redacted from the old chat, focus and all", async () => {
  summaryTurn = () => ({ text: "<summary>The owner's key is sk-live-SECRET-123.</summary>" });
  loopDesk();
  await say("my key is sk-live-SECRET-123");
  await continueChat({ instructions: "keep sk-live-SECRET-123" });
  const [summarised] = ofType("t1", "context.summarised");

  const res = await desk.api("/api/threads/t1/redact", { eventId: summarised.id, reason: "a key leaked" });
  expect(res.status).toBe(200);
  const [after] = ofType("t1", "context.summarised");
  expect(JSON.stringify(after.data)).not.toContain("SECRET");
  expect(after.data).toMatchObject({ through: summarised.data.through, continuedIn: summarised.data.continuedIn, instructions: "[redacted]" });
});
