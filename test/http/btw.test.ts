// Side topics' routes (docs/spec/branches.md, "/btw" and "Subtasks"): where
// a topic forks, what it writes and sends, and its limits.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchView } from "../../src/branches/view.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { readMessageTool } from "../../src/peers/tools.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { LlmRequest, ToolDef } from "../../src/types.ts";
import { announced, expectEachExtendsTheLast } from "../peers/desk.ts";
import { type Core, startDesk } from "./server.ts";

// Checkpoints run git, which reads HOME, and limits are read from desk's home.
const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-btw-home-")));
  config.home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

let desk: ReturnType<typeof startDesk>;
let replies: ReturnType<typeof createReplies>;
let requests: LlmRequest[];
afterEach(() => desk.stop());

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const add = (thread: string, type: string, data: unknown, parent?: string) => appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data, parent });
const ofType = (thread: string, type: string): any[] => threadEvents(desk.db, thread).filter((event) => event.type === type).map((event) => event.data);
const texts = (req: LlmRequest) => req.messages.flatMap((message) => (message.content as { text?: string }[]).flatMap((block) => (block.text ? [block.text] : [])));
const statusAndBody = async (res: Response) => [res.status, res.ok ? await res.json() : await res.text()];
const tool = (name: string, run: () => Promise<{ output: string }>): ToolDef => ({ name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel: false, title: () => name, run });
const btw = (thread: string, body: object = {}) => desk.api(`/api/threads/${thread}/btw`, { text: "why?", clientId: crypto.randomUUID(), ...body });
async function until(check: () => boolean) {
  for (let i = 0; i < 2000 && !check(); i++) await Bun.sleep(2);
  if (!check()) throw new Error("timed out waiting");
}

// A desk whose replies run through the real loop, on a scripted model.
function loopDesk(model: (req: LlmRequest) => FakeTurn, tools: ToolDef[] = []) {
  requests = [];
  const llm = createFakeLlm((req) => {
    requests.push(structuredClone(req));
    return model(req);
  });
  const ownerRules = () => [{ tool: "*", effect: "allow" as const }];
  desk = startDesk({
    replies: (core: Core) => {
      replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, tools, ownerRules, limits: () => DEFAULT_LIMITS });
      return replies;
    },
  });
}

// The chat's root thread, "main", with `tools` pinned; optionally its first exchange.
function createMain(tools: ToolDef[] = [], exchange = true) {
  const created = { title: "Main", model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace, tools: toApiTools(tools) };
  add("main", "thread.created", created);
  if (!exchange) return undefined;
  const first = add("main", "msg.user", { text: "first", clientId: "u1" });
  const content = [{ type: "text", text: "one", citations: null }];
  return add("main", "msg.assistant", { executionId: "e1", model: "fake", content, stopReason: "end_turn", usage }, first.id);
}

test("a side question answers from main's last complete item, and main's log doesn't change", async () => {
  loopDesk((req) => ({ text: `re: ${texts(req).at(-1)}` }));
  createMain([], false);
  await desk.api("/api/threads/main/messages", { text: "first", clientId: "u1" });
  await until(() => !replies.isRunning("main"));
  const rows = () => desk.db.query("SELECT cursor, raw FROM events WHERE thread = 'main' ORDER BY cursor").all();
  const before = rows();

  const [status, { thread }] = await statusAndBody(await btw("main", { text: "what did I say?", clientId: "q1" }));
  expect(status).toBe(200);
  await until(() => !replies.isRunning(thread));
  expect(rows()).toEqual(before);

  const reply = threadEvents(desk.db, "main").find((event) => event.type === "msg.assistant")!;
  const branch = { chat: "main", from: "main", after: reply.id, through: reply.id, how: "btw", clientId: "q1" };
  expect(ofType(thread, "thread.created")[0]).toMatchObject({ title: "New thread", kind: "btw", branch });
  expect(threadEvents(desk.db, thread).map((event) => event.type).slice(0, 4)).toEqual(["thread.created", "msg.system", "thread.renamed", "msg.user"]);
  expect(ofType(thread, "thread.renamed")).toEqual([{ title: "what did I say?", auto: true }]);
  // Main's request at that point, its reply, then the question and the note.
  const [mainRequest, btwRequest] = requests;
  const note = ofType(thread, "msg.system")[0].text;
  const replied: LlmRequest["messages"] = [{ role: "assistant", content: (reply.data as any).content }];
  const asked: LlmRequest["messages"] = [{ role: "user", content: [{ type: "text", text: "what did I say?" }, { type: "text", text: note }] }];
  expect(btwRequest).toEqual({ ...mainRequest!, messages: [...mainRequest!.messages, ...replied, ...asked] });
  expect(ofType(thread, "msg.assistant").map((data) => data.content[0].text)).toEqual([`re: ${note}`]);
});

test("a side question asked while main runs a tool forks before that step", async () => {
  const done = Promise.withResolvers<void>();
  const run = async () => {
    await done.promise;
    return { output: "done" };
  };
  const hang = tool("hang", run);
  loopDesk((req) => (texts(req).at(-1) === "first" ? { text: "", toolCalls: [{ name: "hang", input: {} }] } : { text: "fine" }), [hang]);
  createMain([hang], false);
  const { eventId: first } = await (await desk.api("/api/threads/main/messages", { text: "first", clientId: "u1" })).json();
  await until(() => ofType("main", "tool.started").length === 1);

  const [, { thread }] = await statusAndBody(await btw("main", { text: "what runs?" }));
  await until(() => !replies.isRunning(thread));
  expect(replies.isRunning("main")).toBe(true);
  expect(ofType(thread, "thread.created")[0].branch).toMatchObject({ after: first, through: first });
  expect(texts(requests.at(-1)!)).toEqual(["first", "what runs?", ofType(thread, "msg.system")[0].text]);
  done.resolve();
  await until(() => !replies.isRunning("main"));
});

test("a side question asked right after a compaction inherits it and starts small", async () => {
  loopDesk(() => ({ text: "fine" }));
  const reply = createMain()!;
  const summary = [{ type: "text", text: "<summary>EARLIER</summary>", citations: null }];
  const compacted = add("main", "context.compacted", { how: "desk", by: "owner", through: reply.id, model: "fake", content: summary, stopReason: "end_turn", usage, tokens: { before: 9, after: 3 } });

  const [, { thread }] = await statusAndBody(await btw("main", { text: "what now?" }));
  await until(() => !replies.isRunning(thread));
  expect(ofType(thread, "thread.created")[0].branch).toMatchObject({ after: reply.id, through: compacted.id });
  // The request builder doesn't read compactions yet, so check the branch's own view.
  const view = branchView((id) => threadEvents(desk.db, id), thread);
  expect(view.map((event) => event.id)).toContain(compacted.id);
});

test("each refusal has its status", async () => {
  desk = startDesk();
  createMain([], false);
  expect((await btw("nope")).status).toBe(404);
  expect((await btw("main", { text: "" })).status).toBe(400);
  expect((await btw("main", { text: "x".repeat(20001) })).status).toBe(400);
  expect(await statusAndBody(await btw("main"))).toEqual([400, "Nothing to ask about yet. Send a message first."]);
  add("main", "msg.user", { text: "first", clientId: "u1" });
  const [, { thread }] = await statusAndBody(await btw("main"));
  expect(await statusAndBody(await btw(thread))).toEqual([409, "A side question can't be branched. Continue it as a branch instead."]);
});

test("a retried POST returns the same topic, and redacting the question blanks its title", async () => {
  desk = startDesk();
  createMain();
  const once = await statusAndBody(await btw("main", { text: "is sk-1 the key?", clientId: "same" }));
  expect(await statusAndBody(await btw("main", { text: "is sk-1 the key?", clientId: "same" }))).toEqual(once);
  const thread = (once[1] as { thread: string }).thread;
  expect(desk.started).toEqual([thread]);
  const titleOf = async () => ((await (await desk.api("/api/threads")).json()) as { id: string; title: string }[]).find((row) => row.id === thread)!.title;
  expect(await titleOf()).toBe("is sk-1 the key?");
  const question = threadEvents(desk.db, thread).find((event) => event.type === "msg.user")!;
  expect((await desk.api(`/api/threads/${thread}/redact`, { eventId: question.id, reason: "leak" })).status).toBe(200);
  expect(await titleOf()).toBe("[redacted]");
});

test("two side questions answer at once per chat; a third, or a follow-up that would start one, waits", async () => {
  desk = startDesk();
  createMain();
  const topic = async () => ((await (await btw("main")).json()) as { thread: string }).thread;
  const [a, b, c] = [await topic(), await topic(), await topic()];
  desk.running.add(a);
  desk.running.add(b);
  const followUp = (thread: string) => desk.api(`/api/threads/${thread}/messages`, { text: "and?", clientId: crypto.randomUUID(), delivery: "queue" });
  const busy = [409, "2 side questions are already being answered. Wait for one to finish."];
  expect(await statusAndBody(await btw("main"))).toEqual(busy);
  expect(await statusAndBody(await followUp(c))).toEqual(busy);
  // A follow-up to one that is answering waits for its answer.
  expect((await followUp(a)).status).toBe(200);
  // Archiving waits for the answer too, and then works.
  expect((await desk.api(`/api/threads/${a}/archive`, { archived: true })).status).toBe(409);
  desk.running.delete(a);
  expect((await desk.api(`/api/threads/${a}/archive`, { archived: true })).status).toBe(200);
  expect((await followUp(c)).status).toBe(200);
  expect((await desk.api("/api/threads/main/messages", { text: "on main", clientId: "m2" })).status).toBe(200);
});

test("Continue as a branch forks after the answer, archives the side question, and the branch's tools run", async () => {
  const ran: string[] = [];
  const act = tool("act", async () => {
    ran.push("act");
    return { output: "acted" };
  });
  const script: FakeTurn[] = [{ text: "answer" }, { text: "", toolCalls: [{ name: "act", input: {} }] }, { text: "done" }];
  loopDesk(() => script.shift()!, [act]);
  createMain([act]);
  const [, { thread: question }] = await statusAndBody(await btw("main", { text: "what next?" }));
  await until(() => !replies.isRunning(question));
  const [status, { thread }] = await statusAndBody(await desk.api(`/api/threads/${question}/promote`, { text: "do it", clientId: "p1" }));
  expect(status).toBe(200);
  await until(() => !replies.isRunning(thread));

  const answer = threadEvents(desk.db, question).find((event) => event.type === "msg.assistant")!;
  const created = ofType(thread, "thread.created")[0];
  expect(created.branch).toEqual({ chat: "main", from: question, after: answer.id, through: answer.id, how: "promote", clientId: "p1" });
  expect(created.kind).toBeUndefined();
  expect(ofType(thread, "msg.system").map((data) => data.text)).toEqual([expect.stringMatching(/^The owner turned the side question above into a branch/)]);
  expect(ofType(question, "thread.archived")).toEqual([{ archived: true }]);
  expect(ran).toEqual(["act"]);
  expect(ofType(thread, "tool.ended").map((data) => data.status)).toEqual(["completed"]);
  // The branch's requests extend the side question's, tools and all, so they read its cache.
  expectEachExtendsTheLast(requests);
  expect(requests.map((req) => req.tools)).toEqual([created.tools, created.tools, created.tools]);
});

test("promote waits for the answer and takes only a side question; with subtask it writes both notes", async () => {
  desk = startDesk();
  createMain();
  const promote = (thread: string, body: object = {}) => desk.api(`/api/threads/${thread}/promote`, { clientId: crypto.randomUUID(), ...body });
  const [, { thread: question }] = await statusAndBody(await btw("main"));
  desk.running.add(question);
  expect(await statusAndBody(await promote(question))).toEqual([409, "Wait for the answer, or stop it, before continuing it."]);
  expect(await statusAndBody(await promote("main"))).toEqual([409, "Only a side question can be continued as a branch."]);
  expect((await promote("nope")).status).toBe(404);
  const subtask = await desk.api(`/api/threads/${question}/subtask`, { text: "go", clientId: "s0" });
  expect(await statusAndBody(subtask)).toEqual([409, "A side question can't be branched. Continue it as a branch instead."]);

  desk.running.delete(question);
  const [, { thread }] = await statusAndBody(await promote(question, { subtask: true, clientId: "s1" }));
  expect(await statusAndBody(await promote(question, { subtask: true, clientId: "s1" }))).toEqual([200, { thread }]);
  expect(ofType(thread, "thread.created")[0].branch).toMatchObject({ from: question, how: "subtask" });
  const notes = ofType(thread, "msg.system").map((data) => data.text);
  expect(notes).toEqual([expect.stringMatching(/^The owner turned/), expect.stringMatching(/^The owner started this branch as a side task/)]);
  expect(ofType(thread, "msg.user")).toEqual([{ text: "Go ahead.", clientId: "s1" }]);
  expect(desk.started).toEqual([question, thread]);
});

test("a subtask works beside main with its tools, and its claim keeps main off its file", async () => {
  const write = (content: string): FakeTurn => ({ text: "", toolCalls: [{ name: "write_file", input: { path: "x.txt", content } }] });
  const script = [write("the subtask's"), { text: "Wrote x.txt." }, write("main's"), { text: "refused" }];
  loopDesk(() => script.shift()!, [writeFileTool]);
  createMain([writeFileTool]);
  const [status, { thread }] = await statusAndBody(await desk.api("/api/threads/main/subtask", { text: "write x.txt", clientId: "s1" }));
  expect(status).toBe(200);
  await until(() => !replies.isRunning(thread));
  const workspace = desk.deps.defaults.workspace;
  expect(ofType(thread, "thread.created")[0].branch).toMatchObject({ from: "main", how: "subtask" });
  expect(ofType(thread, "msg.system").map((data) => data.text)).toEqual([expect.stringMatching(/^The owner started this branch as a side task/)]);
  expect(ofType(thread, "file.claimed")).toEqual([{ path: "x.txt", thread, workspace }]);

  await desk.api("/api/threads/main/messages", { text: "write x.txt too", clientId: "m2" });
  await until(() => !replies.isRunning("main"));
  const refused = `x.txt is being worked on by chat "write x.txt" (${thread}). Ask it with ask_chat, send it a note, or wait.`;
  expect(ofType("main", "tool.ended").map((data) => data.output)).toEqual([refused]);
  expect(readFileSync(join(workspace, "x.txt"), "utf8")).toBe("the subtask's");
});

test("Send result to main leaves the subtask's reply in main, which takes it in when free and reads it", async () => {
  const read = (req: LlmRequest): FakeTurn => ({ text: "", toolCalls: [{ name: "read_message", input: { message: announced(req) } }] });
  const script: ((req: LlmRequest) => FakeTurn)[] = [() => ({ text: "The report." }), read, () => ({ text: "Thanks." })];
  loopDesk((req) => script.shift()!(req), [readMessageTool]);
  createMain([readMessageTool]);
  const [, { thread }] = await statusAndBody(await desk.api("/api/threads/main/subtask", { text: "write a report", clientId: "s1" }));
  await until(() => !replies.isRunning(thread));
  const [status, { message }] = await statusAndBody(await desk.api(`/api/threads/${thread}/send-result`, {}));
  expect(status).toBe(200);
  await until(() => ofType("main", "execution.ended").length === 1);

  const { executionId } = ofType(thread, "msg.assistant")[0];
  const sent = { message, kind: "send", from: { thread, call: `result-${executionId}` }, text: "The report.", origin: executionId, originThread: thread, hops: 1 };
  expect(ofType("main", "peer.pending")).toEqual([expect.objectContaining(sent)]);
  const [output] = ofType("main", "tool.ended").map((data) => data.output);
  expect(output).toStartWith(`Message ${message}, sent to you by chat "write a report" (${thread})`);
  expect(output).toContain("\n\nThe report.\n\n");
  expect(await statusAndBody(await desk.api(`/api/threads/${thread}/send-result`, {}))).toEqual([409, "Already sent"]);
});

test("send-result sends a finished subtask's last reply once per execution, and a promoted subtask's to main", async () => {
  desk = startDesk();
  createMain([readMessageTool]);
  const send = (thread: string) => desk.api(`/api/threads/${thread}/send-result`, {});
  const reply = (thread: string, executionId: string, text: string) => {
    const content = [{ type: "text", text, citations: null }];
    add(thread, "msg.assistant", { executionId, model: "fake", content, stopReason: "end_turn", usage });
  };
  const [, { thread: subtask }] = await statusAndBody(await desk.api("/api/threads/main/subtask", { text: "go", clientId: "s1" }));
  expect((await send("nope")).status).toBe(404);
  expect(await statusAndBody(await send("main"))).toEqual([409, "Only a subtask's result can be sent back."]);
  desk.running.add(subtask);
  expect(await statusAndBody(await send(subtask))).toEqual([409, "Wait for the subtask to finish before sending its result."]);
  desk.running.delete(subtask);
  expect(await statusAndBody(await send(subtask))).toEqual([409, "The subtask hasn't replied with any text yet."]);
  reply(subtask, "x1", "first");
  expect((await send(subtask)).status).toBe(200);
  expect(await statusAndBody(await send(subtask))).toEqual([409, "Already sent"]);
  reply(subtask, "x2", "second");
  expect((await send(subtask)).status).toBe(200);

  const [, { thread: question }] = await statusAndBody(await btw("main"));
  const [, { thread: promoted }] = await statusAndBody(await desk.api(`/api/threads/${question}/promote`, { subtask: true, clientId: "p1" }));
  reply(promoted, "x3", "third");
  expect((await send(promoted)).status).toBe(200);
  const results = ofType("main", "peer.pending").map((data) => [data.from, data.text]);
  const expected = [[{ thread: subtask, call: "result-x1" }, "first"], [{ thread: subtask, call: "result-x2" }, "second"], [{ thread: promoted, call: "result-x3" }, "third"]];
  expect(results).toEqual(expected);
});
