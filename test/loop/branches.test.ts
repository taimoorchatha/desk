// Branches through the real reply loop (docs/spec/branches.md, TA3): a
// branch replies from its view, beside its parent, under the parent's
// "always" answers, each request extending the last, and a restart repairs
// only the branch it cut.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forkPoint } from "../../src/branches/view.ts";
import { createBus, type Bus } from "../../src/bus.ts";
import { snapshot } from "../../src/checkpoints/git.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies, type ReplyDeps } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { AppendInput, EventData, LlmRequest, PermissionRule, ToolDef } from "../../src/types.ts";
import { expectEachExtendsTheLast } from "../peers/desk.ts";

// Snapshots run git, which reads its config from HOME.
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-branch-loop-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

const clock = createClock();
let db: Database;
let workspace: string;
let bus: Bus;
let deps: ReplyDeps;
let replies: ReturnType<typeof createReplies>;
let requests: LlmRequest[];
let model: (req: LlmRequest) => FakeTurn;

function tool(name: string, run: ToolDef["run"] = async () => ({ output: `${name} ran` })): ToolDef {
  return { name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel: false, title: () => name, run };
}

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  bus = createBus();
  requests = [];
});

function setup(tools: ToolDef[], ownerRules: () => PermissionRule[] = () => [{ tool: "*", effect: "allow" }], extra: Partial<ReplyDeps> = {}) {
  const llm = createFakeLlm((req) => (requests.push(structuredClone(req)), model(req)));
  deps = { db, node: "node-a", clock, llm, bus, maxTokens: 1000, tools, ownerRules, limits: () => DEFAULT_LIMITS, ...extra };
  replies = createReplies(deps);
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-branch-loop-")));
  write({ thread: "t1", type: "thread.created", data: { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools(tools) } });
}

// As the routes write: commit, then publish.
function write(input: AppendInput) {
  const event = appendEvent(db, "node-a", clock, input);
  bus.publish({ type: "event", event });
  return event;
}
function say(thread: string, text: string) {
  write({ thread, type: "msg.user", data: { text, clientId: text } });
  replies.start(thread);
}
async function until(check: () => boolean) {
  for (let i = 0; i < 2000 && !check(); i++) await Bun.sleep(2);
  if (!check()) throw new Error("timed out waiting");
}
const idle = (...threads: string[]) => until(() => threads.every((thread) => !replies.isRunning(thread)));
const ofType = (thread: string, type: string): any[] => threadEvents(db, thread).filter((event) => event.type === type).map((event) => event.data);
const textsOf = (req: LlmRequest) => req.messages.flatMap((message) => (message.content as { type: string; text?: string }[]).flatMap((block) => (block.type === "text" ? [block.text!] : [])));
const endsWithResult = (req: LlmRequest) => JSON.stringify(req.messages.at(-1)).includes("tool_result");

// "Branch from here" on t1's latest reply, as the fork route writes it.
async function branchAfterFirstReply(thread: string) {
  model = () => ({ text: "one" });
  say("t1", "first");
  await idle("t1");
  const parent = threadEvents(db, "t1");
  const point = forkPoint(parent, parent.findLast((event) => event.type === "msg.assistant")!.id, "after");
  if ("refused" in point) throw new Error(point.refused);
  const branch = { chat: "t1", from: "t1", how: "after", ...point };
  write({ thread, type: "thread.created", data: { ...(parent[0]!.data as object), title: "Branch", branch } });
}

test("a branch and its parent reply at the same time, each from its own history", async () => {
  setup([]);
  await branchAfterFirstReply("b1");
  model = (req) => ({ text: `re: ${textsOf(req).at(-1)}`, delayMs: 20 });
  say("t1", "parent next");
  say("b1", "branch next");
  expect([replies.isRunning("t1"), replies.isRunning("b1")]).toEqual([true, true]);
  await idle("t1", "b1");
  expect(requests.slice(1).map(textsOf).sort()).toEqual([
    ["first", "one", "branch next"],
    ["first", "one", "parent next"],
  ]);
  expect(ofType("b1", "msg.assistant").map((data) => data.content[0].text)).toEqual(["re: branch next"]);
  expect(ofType("t1", "msg.assistant").map((data) => data.content[0].text)).toEqual(["one", "re: parent next"]);
});

test("the parent's \"always\" answers hold in a branch", async () => {
  setup([tool("change")], () => [{ tool: "*", effect: "allow" }, { tool: "change", effect: "ask" }]);
  // The owner allows t1's ask always; an ask in the branch would be denied.
  bus.subscribe((frame) => {
    if (frame.type !== "event" || frame.event.type !== "perm.asked") return;
    const { thread, data } = frame.event;
    const decision = thread === "t1" ? "allow_always" : "deny";
    setTimeout(() => replies.answer(thread, (data as EventData["perm.asked"]).askId, decision), 0);
  });
  model = (req) => (endsWithResult(req) ? { text: "done" } : { text: "", toolCalls: [{ name: "change", input: {} }] });
  say("t1", "change it");
  await idle("t1");
  expect(ofType("t1", "perm.rule")).toHaveLength(1);
  await branchAfterFirstReply("b1");
  model = (req) => (endsWithResult(req) ? { text: "done" } : { text: "", toolCalls: [{ name: "change", input: {} }] });
  say("b1", "change it again");
  await idle("b1");
  expect(ofType("b1", "perm.asked")).toEqual([]);
  expect(ofType("b1", "tool.ended")).toEqual([expect.objectContaining({ status: "completed", output: "change ran" })]);
});

test("each request of a branch extends the last, step after step", async () => {
  setup([tool("probe")]);
  await branchAfterFirstReply("b1");
  const start = requests.length;
  let steps = 0;
  model = () => (++steps <= 5 ? { text: `step ${steps}`, toolCalls: [{ name: "probe", input: {} }] } : { text: "done" });
  say("b1", "go");
  await idle("b1");
  const branchRequests = requests.slice(start);
  expect(branchRequests).toHaveLength(6);
  expect(textsOf(branchRequests[0]!)).toEqual(["first", "one", "go"]);
  expectEachExtendsTheLast(branchRequests);
});

test("a restart in the middle of a branch's reply cuts and continues the branch only", async () => {
  setup([tool("hang", () => new Promise(() => {}))]);
  await branchAfterFirstReply("b1");
  model = () => ({ text: "", toolCalls: [{ name: "hang", input: {} }] });
  say("b1", "work");
  await until(() => ofType("b1", "tool.started").length === 1);
  const parent = threadEvents(db, "t1");

  model = () => ({ text: "resumed" });
  replies = createReplies(deps);
  replies.resume();
  await until(() => ofType("b1", "execution.ended").length === 2);
  expect(ofType("b1", "execution.ended").map((data) => data.outcome)).toEqual(["cut", "done"]);
  expect(threadEvents(db, "t1")).toEqual(parent);
  const resumed = requests.at(-1)!;
  expect(textsOf(resumed).slice(0, 3)).toEqual(["first", "one", "work"]);
  expect(JSON.stringify(resumed.messages.at(-1))).toContain("desk restarted before this finished");
});

test("a branch can't edit a file its parent read until it reads the file itself", async () => {
  setup([readFileTool, editFileTool]);
  writeFileSync(join(workspace, "a.txt"), "hello\n");
  const read = { name: "read_file", input: { path: "a.txt" } };
  model = (req) => (endsWithResult(req) ? { text: "read it" } : { text: "", toolCalls: [read] });
  say("t1", "read a.txt");
  await idle("t1");
  await branchAfterFirstReply("b1");

  const edit = { name: "edit_file", input: { path: "a.txt", old_text: "hello", new_text: "bye" } };
  const turns: FakeTurn[] = [{ text: "", toolCalls: [edit] }, { text: "", toolCalls: [read] }, { text: "", toolCalls: [edit] }, { text: "edited" }];
  model = () => turns.shift()!;
  say("b1", "edit it");
  await idle("b1");
  const outputs = ofType("b1", "tool.ended").map((data) => data.output as string);
  expect(outputs[0]).toContain("read it first");
  expect(readFileSync(join(workspace, "a.txt"), "utf8")).toBe("bye\n");
});

test("a branch and its parent snapshotting one folder at once both get a checkpoint", async () => {
  setup([writeFileTool], undefined, { checkpoint: snapshot });
  await branchAfterFirstReply("b1");
  const write = (req: LlmRequest) => ({ name: "write_file", input: { path: `${textsOf(req).at(-1)}.txt`, content: "x" } });
  model = (req) => (endsWithResult(req) ? { text: "wrote" } : { text: "", toolCalls: [write(req)] });
  say("t1", "parent");
  say("b1", "branch");
  await idle("t1", "b1");
  expect(ofType("t1", "checkpoint.created")).toEqual([expect.objectContaining({ workspace })]);
  expect(ofType("b1", "checkpoint.created")).toEqual([expect.objectContaining({ workspace })]);
  expect([readFileSync(join(workspace, "parent.txt"), "utf8"), readFileSync(join(workspace, "branch.txt"), "utf8")]).toEqual(["x", "x"]);
});

test("a secret redacted in the parent leaves both threads' next requests, with the thinking that saw it", async () => {
  setup([]);
  model = () => ({ text: "noted", thinking: "the key is sk-1, noted" });
  say("t1", "the key is sk-1");
  await idle("t1");
  await branchAfterFirstReply("b1");
  model = () => ({ text: "ok", thinking: "fine" });
  say("b1", "in the branch");
  await idle("b1");
  expect(JSON.stringify(requests.at(-1))).toContain("the key is sk-1, noted");

  const secret = threadEvents(db, "t1").find((event) => event.type === "msg.user")!;
  bus.publish({ type: "event", event: redact(db, "node-a", clock, secret, "leak")[0]! });
  const start = requests.length;
  say("t1", "after");
  say("b1", "after");
  await idle("t1", "b1");
  const next = requests.slice(start);
  expect(next).toHaveLength(2);
  for (const request of next) {
    expect(JSON.stringify(request)).not.toContain("sk-1");
    // Each thread's replies stored before the redaction, the branch's own too.
    const replies = request.messages.filter((message) => message.role === "assistant");
    expect(JSON.stringify(replies)).not.toContain("thinking");
  }
});
