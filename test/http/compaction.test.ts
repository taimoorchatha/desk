// /compact, its Stop and its Undo (docs/spec/compaction.md, decisions 5, 10
// and 15): run under reply.ts's hold, on the real reply loop and the fake model.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summaryPrompt } from "../../src/compaction/prompt.ts";
import { config } from "../../src/config.ts";
import { createCompactionRoutes, MAX_FOCUS_CHARS } from "../../src/http/compaction.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { Llm, LlmRequest, ServerFrame } from "../../src/types.ts";
import { type Core, startDesk } from "./server.ts";

// Limits and permissions are read from desk's home: a temp one, never the owner's.
const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-compact-home-")));
  config.home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

let desk: ReturnType<typeof startDesk>;
let replies: ReturnType<typeof createReplies>;
// While set, the fake waits for it before a summary or a reply.
let summaryGate: PromiseWithResolvers<void> | undefined;
let replyGate: PromiseWithResolvers<void> | undefined;
// The summary prompt each compaction sent, on either path.
let prompts: string[] = [];
afterEach(() => {
  summaryGate?.resolve();
  replyGate?.resolve();
  summaryGate = undefined;
  replyGate = undefined;
  prompts = [];
  desk.stop();
});

// The observer's one message is a plain string.
const blocksOf = (content: unknown) => (typeof content === "string" ? [{ text: content }] : (content as { text?: string }[]));
const texts = (req: LlmRequest) => req.messages.flatMap((message) => blocksOf(message.content).flatMap((block) => (block.text ? [block.text] : [])));
const isSummary = (req: LlmRequest) => texts(req).at(-1)?.startsWith("Write a summary") ?? false;
const types = () => threadEvents(desk.db, "t1").map((event) => event.type);
const ofType = (type: string): any[] => threadEvents(desk.db, "t1").filter((event) => event.type === type);
const statusAndBody = async (res: Response) => [res.status, res.ok ? await res.json() : await res.text()];
const compact = (body: object = {}) => desk.api("/api/threads/t1/compact", { clientId: crypto.randomUUID(), ...body });
const undo = (compaction: string) => desk.api("/api/threads/t1/compact/undo", { compaction });
const stop = () => fetch(`http://${desk.host}/api/threads/t1/compact`, { method: "DELETE", headers: { ...desk.headers, "content-type": "application/json" } });
async function until(check: () => boolean) {
  for (let i = 0; i < 2000 && !check(); i++) await Bun.sleep(2);
  if (!check()) throw new Error("timed out waiting");
}

function compactionStarted(): Promise<void> {
  return new Promise((resolve) => desk.bus.subscribe((frame) => frame.type === "compaction.live" && frame.state === "running" && resolve()));
}

function waitOrAbort(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")), { once: true });
    void gate.then(resolve);
  });
}

// A desk on the real reply loop, whose /compact uses the same fake model.
// Each reply says its request was 1,000 tokens per owner message so far.
function loopDesk() {
  const fake = createFakeLlm((req) => {
    if (isSummary(req)) return { text: "<summary>Two questions.</summary>" };
    const asked = req.messages.filter((message) => message.role === "user").length;
    return { text: "ok", usage: { input: 1000 * asked, output: 10, cacheRead: 0, cacheWrite: 0 } };
  });
  const llm: Llm = {
    ...fake,
    async stream(req, onEvent, signal) {
      if (isSummary(req)) prompts.push(texts(req).at(-1)!);
      const gate = isSummary(req) ? summaryGate : replyGate;
      if (gate) await waitOrAbort(gate.promise, signal);
      return fake.stream(req, onEvent, signal);
    },
    compact(req, instructions, signal) {
      prompts.push(instructions);
      return fake.compact!(req, instructions, signal);
    },
  };
  desk = startDesk({
    replies: (core: Core) => {
      replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, limits: () => DEFAULT_LIMITS });
      return replies;
    },
    // No llm here: serve.ts passes none, so the route reaches the model
    // through the reply loop, as it does in a real desk.
    extraRoutes: (_guard, deps) => createCompactionRoutes(deps),
  });
  const created = { title: "T", model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace, tools: [] };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "thread.created", data: created });
}

async function say(text: string): Promise<void> {
  await desk.api("/api/threads/t1/messages", { text, clientId: text });
  await until(() => !replies.isRunning("t1"));
}

test("without a model connection /compact says so; an unknown chat is a 404", async () => {
  desk = startDesk();
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "thread.created", data: { title: "T", model: "fake", effort: "medium", system: "" } });

  expect(await statusAndBody(await compact())).toEqual([503, "This desk has no model connection for its routes, so it can't compact."]);
  expect((await desk.api("/api/threads/nope/compact", { clientId: "c" })).status).toBe(404);
});

test("/compact stores the owner's compaction with the focus, and the page sees it run", async () => {
  loopDesk();
  await say("one");
  await say("two");
  const frames: ServerFrame[] = [];
  desk.bus.subscribe((frame) => frames.push(frame));

  const [status, answer] = await statusAndBody(await compact({ instructions: "keep names" }));

  expect(status).toBe(200);
  const [compacted] = ofType("context.compacted");
  expect(answer).toEqual({ outcome: "compacted", eventId: compacted.id });
  expect(compacted.data).toMatchObject({ by: "owner", how: "desk", instructions: "keep names" });
  expect(frames.filter((frame) => frame.type === "compaction.live").map((frame: any) => frame.state)).toEqual(["running", "ended"]);
  expect(frames).toContainEqual({ type: "event", event: compacted });
});

test("a refused cut is a 409 in the runner's words, and writes nothing", async () => {
  loopDesk();
  expect(await statusAndBody(await compact())).toEqual([409, "Nothing to compact yet."]);
  await say("one");
  expect((await compact()).status).toBe(200);
  expect(await statusAndBody(await compact())).toEqual([409, "Nothing new since the last compaction."]);
  expect(ofType("context.compacted")).toHaveLength(1);
});

test("a share outside 10% to 90%, or not whole, is refused before anything runs", async () => {
  loopDesk();
  await say("one");
  for (const percent of [5, 95, 40.5]) {
    const [status, text] = await statusAndBody(await compact({ percent }));
    expect(status).toBe(400);
    expect(text).toContain("Pick a share from 10% to 90%");
  }
  expect(ofType("context.compacted")).toHaveLength(0);
});

test("/compact N% condenses the oldest part, and says how much when the first turn alone is over N", async () => {
  loopDesk();
  await say("one");
  await say("two");

  const [status, answer] = await statusAndBody(await compact({ percent: 10 }));

  expect(status).toBe(200);
  const [compacted] = ofType("context.compacted");
  const firstReply = ofType("msg.assistant")[0];
  expect(compacted.data).toMatchObject({ percent: 10, through: firstReply.parent });
  expect(answer.share).toBeGreaterThan(10);
});

test("the focus is capped so desk's prompt and it fit Anthropic's 16,384 characters", async () => {
  loopDesk();
  await say("one");
  expect(summaryPrompt("x".repeat(MAX_FOCUS_CHARS)).length).toBe(16_384);

  const [status, text] = await statusAndBody(await compact({ instructions: "x".repeat(MAX_FOCUS_CHARS + 1) }));
  expect(status).toBe(400);
  expect(text).toContain(`Keep the focus to ${MAX_FOCUS_CHARS} characters.`);
  expect((await compact({ instructions: "x".repeat(MAX_FOCUS_CHARS) })).status).toBe(200);
});

test("the owner's 'What summaries should keep' setting follows the focus, on desk's path and the API's", async () => {
  loopDesk();
  writeFileSync(desk.deps.settingsFile!, JSON.stringify({ compaction: { instructions: "keep test names" } }));
  await say("one");
  const created = ofType("thread.created")[0];
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t2", type: "thread.created", data: { ...created.data, model: "claude-opus-5-5" } });
  await desk.api("/api/threads/t2/messages", { text: "one", clientId: "t2-one" });
  await until(() => !replies.isRunning("t2"));

  expect((await compact({ instructions: "keep paths" })).status).toBe(200);
  expect((await desk.api("/api/threads/t2/compact", { clientId: "t2-c" })).status).toBe(200);

  const kept = "What every summary should keep, from the owner's settings: keep test names";
  expect(prompts).toEqual([summaryPrompt("keep paths", "keep test names"), summaryPrompt(undefined, "keep test names")]);
  expect(prompts.every((prompt) => prompt.endsWith(kept))).toBe(true);
  expect(threadEvents(desk.db, "t2").find((event) => event.type === "context.compacted")!.data).toMatchObject({ how: "anthropic" });
});

test("/compact condenses with the chat's own flavour first, then settings.json's", async () => {
  loopDesk();
  writeFileSync(desk.deps.settingsFile!, JSON.stringify({ compaction: { flavour: "summary" } }));
  await desk.api("/api/threads/t1/compaction", { flavour: "observational" });
  await say("one");
  await say("two");
  expect((await compact()).status).toBe(200);
  expect(ofType("context.compacted").at(-1).data).toMatchObject({ flavour: "observational" });

  desk.stop();
  loopDesk();
  writeFileSync(desk.deps.settingsFile!, JSON.stringify({ compaction: { flavour: "observational" } }));
  await desk.api("/api/threads/t1/compaction", { flavour: "summary" });
  await say("one");
  await say("two");
  expect((await compact()).status).toBe(200);
  expect(ofType("context.compacted").at(-1).data).not.toHaveProperty("flavour");
  expect(ofType("om.observed")).toHaveLength(0);
});

test("with the observe package off, /compact on a chat that chose observational memory condenses with a summary", async () => {
  loopDesk();
  writeFileSync(desk.deps.settingsFile!, JSON.stringify({ disabledPackages: ["observe"] }));
  await desk.api("/api/threads/t1/compaction", { flavour: "observational" });
  await say("one");
  await say("two");
  expect((await compact()).status).toBe(200);
  expect(ofType("context.compacted").at(-1).data).not.toHaveProperty("flavour");
  expect(prompts).toHaveLength(1);
  expect(ofType("om.observed")).toHaveLength(0);
});

test("a focus that the setting pushes past 16,384 characters is refused in words", async () => {
  loopDesk();
  writeFileSync(desk.deps.settingsFile!, JSON.stringify({ compaction: { instructions: "k".repeat(8_000) } }));
  await say("one");
  const room = MAX_FOCUS_CHARS - "\nWhat every summary should keep, from the owner's settings: ".length - 8_000;

  const [status, text] = await statusAndBody(await compact({ instructions: "x".repeat(room + 1) }));
  expect(status).toBe(400);
  expect(text).toBe(`With your "What summaries should keep" setting, keep the focus to ${room} characters.`);
  expect(ofType("context.compacted")).toHaveLength(0);
  expect((await compact({ instructions: "x".repeat(room) })).status).toBe(200);
});

test("a retry with the same clientId gets the first answer, not a second compaction", async () => {
  loopDesk();
  await say("one");
  const first = await (await compact({ clientId: "c1", percent: 50 })).json();
  await say("two");

  expect(await (await compact({ clientId: "c1", percent: 50 })).json()).toEqual(first);
  expect(ofType("context.compacted")).toHaveLength(1);
});

test("while it compacts, a message waits and lands after it, and redact, model and a second /compact are refused", async () => {
  loopDesk();
  await say("one");
  summaryGate = Promise.withResolvers();
  const started = compactionStarted();
  const running = compact();
  await started;

  const posting = desk.api("/api/threads/t1/messages", { text: "meanwhile", clientId: "m1" });
  const target = ofType("msg.user")[0].id;
  expect(await statusAndBody(await desk.api("/api/threads/t1/redact", { eventId: target, reason: "x" }))).toEqual([409, "Wait for this chat's compaction or rewind to end before redacting."]);
  expect(await statusAndBody(await desk.api("/api/threads/t1/settings", { effort: "high" }))).toEqual([409, "Wait for this chat's compaction or rewind to end before changing its model or effort."]);
  expect(await statusAndBody(await compact())).toEqual([409, "This chat is compacting. Try again when it ends."]);
  await Bun.sleep(20);
  expect(ofType("msg.user")).toHaveLength(1);

  summaryGate.resolve();
  expect((await running).status).toBe(200);
  await posting;
  await until(() => !replies.isRunning("t1"));
  const order = types().filter((type) => type === "context.compacted" || type === "msg.user");
  expect(order).toEqual(["msg.user", "context.compacted", "msg.user"]);
});

test("a message from another chat left while it compacts is taken in once it ends", async () => {
  loopDesk();
  await say("one");
  summaryGate = Promise.withResolvers();
  const started = compactionStarted();
  const running = compact();
  await started;

  // What the peer seam does for a send: store peer.pending, then wake the chat.
  const data = { message: "p1", kind: "send", from: { thread: "t2" }, sender: { title: "t2" }, text: "hello from t2", origin: "o1", originThread: "t2", hops: 1 };
  const pending = appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "peer.pending", data: data as any });
  desk.bus.publish({ type: "event", event: pending });
  replies.wake("t1");
  const takenIn = () => ofType("msg.user").some((event) => event.data.from?.peer === "p1");
  expect(takenIn()).toBe(false);

  summaryGate.resolve();
  expect((await running).status).toBe(200);
  await until(takenIn);
  await until(() => !replies.isRunning("t1"));
  const order = types().filter((type) => type === "context.compacted" || type === "msg.user");
  expect(order).toEqual(["msg.user", "context.compacted", "msg.user"]);
});

test("redacting waits for a compaction in a branch whose view holds the event", async () => {
  loopDesk();
  await say("one");
  const [created] = ofType("thread.created");
  const reply = ofType("msg.assistant")[0];
  const branch = { chat: "t1", from: "t1", after: reply.id, through: reply.id, how: "after" };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "b1", type: "thread.created", data: { ...created.data, branch } });
  const redactFirst = () => desk.api("/api/threads/t1/redact", { eventId: ofType("msg.user")[0].id, reason: "leak" });
  // As /compact in the branch holds it.
  expect(replies.hold("b1")).toBe(true);

  expect(await statusAndBody(await redactFirst())).toEqual([409, "Wait for the compactions or rewinds in this chat's branches to end before redacting."]);
  replies.release("b1");
  expect((await redactFirst()).status).toBe(200);
});

test("while a reply runs, /compact and Undo are refused in words", async () => {
  loopDesk();
  await say("one");
  const compacted = await (await compact()).json();
  replyGate = Promise.withResolvers();
  await desk.api("/api/threads/t1/messages", { text: "two", clientId: "two" });

  expect(await statusAndBody(await compact())).toEqual([409, "This chat is replying. Compact when the reply ends."]);
  expect(await statusAndBody(await undo(compacted.eventId))).toEqual([409, "This chat is replying. Undo when the reply ends."]);
  replyGate.resolve();
  await until(() => !replies.isRunning("t1"));
});

test("Stop ends the compaction with nothing written, and frees the chat", async () => {
  loopDesk();
  await say("one");
  expect(await statusAndBody(await stop())).toEqual([409, "This chat isn't compacting."]);
  summaryGate = Promise.withResolvers();
  const started = compactionStarted();
  const running = compact();
  await started;

  expect(await statusAndBody(await stop())).toEqual([200, { stopped: true }]);

  expect(await statusAndBody(await running)).toEqual([200, { outcome: "stopped" }]);
  expect(types().filter((type) => type.startsWith("context."))).toEqual([]);
  expect(replies.hold("t1")).toBe(true);
  replies.release("t1");
});

test("Undo appends the owner's undo once, for a compaction in this chat only", async () => {
  loopDesk();
  await say("one");
  const { eventId } = await (await compact()).json();

  const [status, answer] = await statusAndBody(await undo(eventId));

  expect(status).toBe(200);
  const [undone] = ofType("context.compaction_undone");
  expect(undone.data).toEqual({ compaction: eventId });
  expect(answer).toEqual({ eventId: undone.id });
  expect(await statusAndBody(await undo(eventId))).toEqual([409, "This compaction is already undone."]);
  expect(await statusAndBody(await undo(ofType("msg.user")[0].id))).toEqual([404, "No such compaction in this chat"]);
});

// The live row shows every compaction, and its Stop sends this DELETE; an
// automatic one runs inside the reply, so Stop stops the reply (decision 5).
test("Stop during an automatic compaction stops the reply, with nothing written for it", async () => {
  loopDesk();
  const settings = join(config.home, "settings.json");
  mkdirSync(config.home, { recursive: true });
  writeFileSync(settings, JSON.stringify({ compaction: { windows: { fake: 1000 } } }));
  try {
    await say("one");
    summaryGate = Promise.withResolvers();
    const started = compactionStarted();
    await desk.api("/api/threads/t1/messages", { text: "two", clientId: "two" });
    await started;

    expect(await statusAndBody(await stop())).toEqual([200, { stopped: true }]);

    expect(replies.isRunning("t1")).toBe(false);
    expect(ofType("context.compacted")).toHaveLength(0);
    expect(ofType("execution.ended").at(-1).data).toMatchObject({ outcome: "stopped" });
  } finally {
    rmSync(settings, { force: true });
  }
});
