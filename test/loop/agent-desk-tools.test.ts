// desk's chat tools in a chat on an agent (issue #115), through the real
// reply loop: the fake agent runs inside desk's sandbox and calls them as an
// agent calls an MCP server's tools, and each runs as a call of that chat's
// own turn, with the chat's rules, cards and limits.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { listMemories } from "../../src/memory/store.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { childId } from "../../src/store/lineage.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { PermissionRule } from "../../src/types.ts";
import { fakeAgent, fakeFound } from "../agents/fake-profile.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const clock = createClock();
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-tools-")));
const home = join(base, "home");
const workspace = join(home, "ws");
const elsewhere = join(home, "elsewhere");
const saved = { home: process.env.HOME, deskHome: config.home };
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const temps: string[] = [];
const TOOLS = toApiTools(builtinTools);
const CHAT_TOOLS = ["list_chats", "send_to_chat", "recall", "remember", "forget", "start_chat", "read_chat", "needs_you"];
const chunk = (text: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
const call = (name: string, args: object = {}, more: object = {}) => ({ mcp: { method: "tools/call", params: { name, arguments: args } }, ...more });
// The chats an agent starts run on the fake model; a slow task takes a while.
const fakeModel = createFakeLlm((req) => {
  const sent = JSON.stringify(req.messages);
  if (sent.includes("Count the lines")) return { text: "README.md has 3 lines." };
  if (sent.includes("Slow task")) return { text: "Slowly done.", delayMs: 150 };
  return { text: "ok" };
});
// As desk's connection does, the list names an agent that is on as its own provider's model.
const agentModel = { id: "fake", name: "Fake agent", provider: "fake", efforts: [], contextWindow: 0, tools: "native" as const };
const llm = { ...fakeModel, listModels: async () => [...(await fakeModel.listModels()), agentModel] };
let db: Database;
let runs = 0;
// The folders sit in tmpdir(), where a model may never send a chat, so the shared folders are none.
const noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);

beforeAll(() => {
  mkdirSync(workspace, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  process.env.HOME = home;
  config.home = join(base, "desk-home");
  mkdirSync(config.home);
  // The owner's default model for new chats, which a chat on an agent starts its chats on.
  writeFileSync(join(config.home, "settings.json"), JSON.stringify({ defaults: { model: "fake" } }));
});
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});
afterAll(() => {
  noShared.mockRestore();
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
  for (const folder of [base, ...temps]) rmSync(folder, { recursive: true, force: true });
});

function chat(thread: string, data: object) {
  appendEvent(db, "node-a", clock, { thread, type: "thread.created", data: { title: thread.toUpperCase(), model: "fake", effort: "high", system: thread, workspace, tools: TOOLS, ...data } });
}

// A chat on the fake agent, on its own reply loop.
function agentDesk(script: object, opts: { deskTools?: boolean; pinned?: object[]; ownerRules?: PermissionRule[] } = {}) {
  const thread = `t-agent-tools-${process.pid}-${++runs}`;
  const fake = fakeAgent(thread, script);
  temps.push(fake.temp);
  chat(thread, { title: "Agent chat", system: "", provider: "fake", tools: opts.pinned ?? TOOLS });
  const agents = [{ profile: fake.profile, state: () => ({ on: true, found: fakeFound, deskTools: opts.deskTools ?? true }) }];
  const limits = structuredClone(DEFAULT_LIMITS);
  const ownerRules = () => opts.ownerRules ?? [];
  const replies = createReplies({ limits: () => limits, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, agents, ownerRules, checkpoint: async () => "commit-1" });
  const send = (text: string) => {
    appendEvent(db, "node-a", clock, { thread, type: "msg.user", data: { text, clientId: text } });
    replies.start(thread);
  };
  const dataOf = (id: string, type: string): any[] => threadEvents(db, id).filter((event) => event.type === type).map((event) => event.data);
  const answers = () => fake.received().filter((message) => message.method === "mcp.answer").map((message) => message.params);
  const texts = () => answers().map((answer) => answer.result?.content?.[0]?.text ?? answer.error?.message);
  const execution = () => dataOf(thread, "execution.started")[0].executionId as string;
  const idle = async (id = thread) => {
    await Bun.sleep(5);
    while (replies.isRunning(id)) await Bun.sleep(5);
  };
  // Answers the owner's nth card in the chat, once it shows.
  const allow = async (nth: number) => {
    await until(() => dataOf(thread, "perm.asked").length >= nth);
    const ask = dataOf(thread, "perm.asked")[nth - 1];
    expect(replies.answer(thread, ask.askId, "allow_once")).toBe("answered");
    return ask;
  };
  return { ...fake, thread, replies, limits, send, dataOf, answers, texts, execution, idle, allow };
}

async function until(check: () => boolean) {
  while (!check()) await Bun.sleep(5);
}

describe.skipIf(noSandbox)("desk's chat tools in a chat on an agent", () => {
  test("the agent starts a chat under its own, which shows under it, and reads its report", async () => {
    const fake = agentDesk({ prompts: [{ steps: [
      { mcp: { method: "tools/list" } },
      call("start_chat", { task: "Count the lines in README.md.", title: "Lines" }),
      call("read_chat", { chat: "$chat", wait: true }),
      chunk("It has 3 lines."),
    ] }] });
    fake.send("Start a child chat under this one with this brief: count the lines in README.md.");
    await fake.idle();
    const [listed] = fake.answers();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(CHAT_TOOLS);
    const executionId = fake.execution();
    const callId = `${executionId}/desk-1`;
    const child = childId(fake.thread, executionId, callId);
    expect(fake.texts()[1]).toBe(`Started chat "Lines" (id ${child}) under this one, in ${workspace}, on fake (anthropic), budget 500k tokens. It works on its own. Read its reply with read_chat.`);
    // The sidebar nests a chat by its row's parent.
    expect(db.query("SELECT parent, parent_by FROM threads WHERE id = ?").get(child)).toEqual({ parent: fake.thread, parent_by: "model" });
    expect(fake.dataOf(child, "thread.created")[0]).toMatchObject({ model: "fake", parent: { thread: fake.thread, by: "model", call: callId, execution: executionId, depth: 1 } });
    expect(fake.texts()[2]).toStartWith(`Reply from chat "Lines" (${child}): done, 1 step`);
    expect(fake.texts()[2]).toContain("README.md has 3 lines.");
    expect(fake.dataOf(fake.thread, "tool.started")).toMatchObject([
      { executionId, callId, name: "start_chat", title: 'start chat "Lines"', kind: "other", input: { task: "Count the lines in README.md.", title: "Lines" } },
      { executionId, callId: `${executionId}/desk-2`, name: "read_chat", title: `wait for chat ${child}`, kind: "read" },
    ]);
    expect(fake.dataOf(fake.thread, "tool.ended")).toMatchObject([{ callId, status: "completed" }, { status: "completed" }]);
    expect(fake.dataOf(fake.thread, "execution.ended")).toMatchObject([{ outcome: "done" }]);
    expect(fake.dataOf(fake.thread, "msg.assistant")).toMatchObject([{ content: [{ type: "text", text: "It has 3 lines." }] }]);
  });

  test("start_chat tells the agent its chats start on the owner's default for new chats, since this chat has no model of desk's", async () => {
    const fake = agentDesk({ prompts: [{ steps: [{ mcp: { method: "tools/list" } }] }] });
    fake.send("What can you start?");
    await fake.idle();
    const startChat = fake.answers()[0].result.tools.find((tool: { name: string }) => tool.name === "start_chat");
    expect(startChat.description).toContain("on the owner's default model for new chats unless you name one");
    expect(startChat.description).not.toContain("this chat's folder, model and provider");
    expect(startChat.inputSchema).toMatchObject({
      required: ["task"],
      properties: {
        model: { type: "string", description: "The owner's default model for new chats if absent" },
        provider: { type: "string", description: "The provider that lists the model if absent" },
        effort: { enum: ["low", "medium", "high", "xhigh", "max"], description: "The owner's default effort for new chats if absent" },
        folder: { description: "Where it works; this chat's folder if absent, relative to it" },
      },
    });
  });

  test("the agent hears when a chat it started finishes, and reads its report", async () => {
    const fake = agentDesk({ prompts: [
      { steps: [call("start_chat", { task: "Count the lines in README.md.", title: "Lines" }), chunk("Started it.")] },
      { steps: [call("read_chat", { chat: "$chat" }), chunk("It has 3 lines.")] },
    ] });
    appendEvent(db, "node-a", clock, { thread: fake.thread, type: "children.when_done", data: { mode: "continue" } });
    fake.send("Start a child chat to count the lines in README.md, and tell me when it's done.");
    await until(() => fake.dataOf(fake.thread, "execution.ended").length === 2);
    await fake.idle();
    const executionId = fake.execution();
    const child = childId(fake.thread, executionId, `${executionId}/desk-1`);
    expect(fake.dataOf(fake.thread, "child.triaged")).toMatchObject([{ child, choice: "continue", by: "setting" }]);
    const prompts = fake.received().filter((message) => message.method === "session/prompt");
    const woken = `[desk] Chat ${child}, which this chat started, finished its task (done). Read its reply with read_chat, then carry on with what it was for.`;
    expect(prompts[1]!.params.prompt).toEqual([{ type: "text", text: woken }]);
    expect(fake.texts()[1]).toStartWith(`Reply from chat "Lines" (${child}): done, 1 step`);
    expect(fake.texts()[1]).toContain("README.md has 3 lines.");
    expect(fake.dataOf(fake.thread, "execution.ended")).toMatchObject([{ outcome: "done" }, { outcome: "done" }]);
  });

  test("list_chats and send_to_chat reach the desk chats a desk chat here may, and no agent chat", async () => {
    const fake = agentDesk({ prompts: [{ steps: [
      call("list_chats"),
      call("send_to_chat", { chat: "b", text: "The tests pass." }),
      call("send_to_chat", { chat: "c", text: "Hello." }),
      call("send_to_chat", { chat: "d", text: "Hello." }),
    ] }] });
    chat("b", {});
    chat("c", { provider: "fake" });
    chat("d", { workspace: elsewhere });
    fake.send("Tell chat b the tests pass.");
    // Another folder is past the boundary: the owner's card pairs the two chats, or the message stays.
    await until(() => fake.dataOf(fake.thread, "perm.asked").length === 1);
    const pairing = fake.dataOf(fake.thread, "perm.asked")[0];
    expect(pairing).toMatchObject({ tool: "peer", summary: "Hello.", pairs: [{ sender: fake.thread, target: "d" }], reason: `this chat (${fake.thread}) wants to message chat "D" (d, workspace ${elsewhere}).` });
    expect(fake.replies.answer(fake.thread, pairing.askId, "deny")).toBe("answered");
    await fake.idle();
    const [listed, sent, refused, unpaired] = fake.texts();
    expect(listed).toBe(`b  "B"  workspace ${workspace}`);
    expect(sent).toBe(`Sent to chat "B" (b); it's delivered when that chat is free.`);
    expect(refused).toBe("That chat runs on Fake agent, which can't read messages from other chats.");
    expect(unpaired).toBe("The owner didn't allow this message to another workspace.");
    const executionId = fake.execution();
    expect(fake.dataOf("b", "peer.pending")).toMatchObject([{ kind: "send", text: "The tests pass.", from: { thread: fake.thread, call: `${executionId}/desk-2` }, origin: executionId, originThread: fake.thread, hops: 1 }]);
    expect(fake.dataOf("c", "peer.pending")).toEqual([]);
    expect(fake.dataOf("d", "peer.pending")).toEqual([]);
    expect(fake.dataOf(fake.thread, "tool.ended").map((ended) => ended.status)).toEqual(["completed", "completed", "error", "error"]);
    await fake.idle("b");
  });

  test("remember and forget ask the owner on desk's card, and recall reads unasked", async () => {
    const fake = agentDesk({ prompts: [{ steps: [
      call("remember", { text: "Tests run with bun test." }),
      call("recall", { query: "bun test" }),
      call("forget", { id: "$memory" }),
    ] }] });
    fake.send("Remember that the tests run with bun test, then forget it.");
    const saveAsk = await fake.allow(1);
    expect(saveAsk).toMatchObject({ tool: "remember", summary: "Tests run with bun test.", once: true, executionId: fake.execution(), callId: `${fake.execution()}/desk-1` });
    const forgetAsk = await fake.allow(2);
    expect(forgetAsk).toMatchObject({ tool: "forget", summary: "Tests run with bun test.", callId: `${fake.execution()}/desk-3` });
    await fake.idle();
    const [memory] = listMemories(db);
    expect(memory).toMatchObject({ text: "Tests run with bun test.", scope: { folder: workspace }, by: { thread: fake.thread, call: `${fake.execution()}/desk-1`, asked: "card" } });
    const [savedText, recalled, forgot] = fake.texts();
    expect(savedText).toBe(`Saved as ${memory!.id} for chats in ${workspace}. New chats will see it; this chat already has it.`);
    expect(recalled).toContain("Tests run with bun test.");
    expect(forgot).toStartWith(`Forgot ${memory!.id}.`);
    expect(fake.dataOf(fake.thread, "perm.asked")).toHaveLength(2);
  });

  test("needs_you marks the agent's chat with what it needs from the owner, and takes it back (issue #140)", async () => {
    const fake = agentDesk({ prompts: [{ steps: [
      call("needs_you", { need: "sign-in", next: "sign in to the dashboard" }),
      call("needs_you", { need: "none" }),
      chunk("Done."),
    ] }] }, { ownerRules: [{ tool: "needs_you", effect: "allow" }] });
    fake.send("Check the dashboard.");
    await fake.idle();
    const calls = [`${fake.execution()}/desk-1`, `${fake.execution()}/desk-2`];
    expect(fake.dataOf(fake.thread, "needs.you")).toEqual([{ need: "sign-in", next: "sign in to the dashboard", call: calls[0] }, { need: "none", call: calls[1] }]);
    expect(fake.texts()[0]).toBe('desk shows the owner "Needs you: sign in to the dashboard" on this chat until they reply. Stop here and wait for them.');
    expect(fake.dataOf(fake.thread, "tool.started")[0]).toMatchObject({ name: "needs_you", callId: `${fake.execution()}/desk-1` });
  });

  test("the chat reads, and gives tasks to, only the chats it started", async () => {
    chat("x", {});
    const executionId = "e-x";
    const others = childId("x", executionId, "call-x");
    chat(others, { parent: { thread: "x", by: "model", call: "call-x", execution: executionId, depth: 1, budget: 1000 } });
    const fake = agentDesk({ prompts: [{ steps: [
      call("read_chat", { chat: others }),
      call("start_chat", { chat: others, task: "Do more." }),
      call("read_chat", { chat: "x" }),
    ] }] });
    fake.send("Read x's chat.");
    await fake.idle();
    expect(fake.texts()).toEqual([`This chat didn't start chat ${others}.`, `This chat didn't start chat ${others}.`, "This chat didn't start chat x."]);
    expect(fake.dataOf(others, "msg.user")).toEqual([]);
  });

  test("the limits hold: a chat past the live limit or the depth limit isn't started", async () => {
    const live = agentDesk({ prompts: [{ steps: [call("start_chat", { task: "Slow task." }), call("start_chat", { task: "Count the lines in README.md." })] }] });
    live.limits.children.maxLive = 1;
    live.send("Start two chats.");
    await live.idle();
    expect(live.texts()[0]).toStartWith('Started chat "Slow task."');
    expect(live.texts()[1]).toBe("The chats models started in this family already run at the limit, 1 at once (limits.children.maxLive). Wait for one to finish.");
    const deep = agentDesk({ prompts: [{ steps: [call("start_chat", { task: "Count the lines in README.md." })] }] });
    deep.limits.children.maxDepth = 0;
    deep.send("Start a chat.");
    await deep.idle();
    expect(deep.texts()).toEqual(["Chats nest at most 0 deep, and this chat is 0 deep, so it can't start one under it."]);
    expect(db.query("SELECT COUNT(*) AS count FROM threads WHERE parent = ?").get(deep.thread)).toEqual({ count: 0 });
    await live.idle(childId(live.thread, live.execution(), `${live.execution()}/desk-1`));
  });

  test("the owner's rules hold for the agent's calls as for a desk chat's", async () => {
    const fake = agentDesk({ prompts: [{ steps: [call("start_chat", { task: "Count the lines in README.md." })] }] }, { ownerRules: [{ tool: "start_chat", effect: "deny" }] });
    fake.send("Start a chat.");
    await fake.idle();
    expect(fake.texts()).toEqual(["A permission rule refused this."]);
    expect(fake.answers()[0].result.isError).toBe(true);
    expect(db.query("SELECT COUNT(*) AS count FROM threads WHERE parent = ?").get(fake.thread)).toEqual({ count: 0 });
  });

  test("with the switch off, or no chat tools pinned, the agent gets no server and desk runs nothing", async () => {
    const script = { prompts: [{ steps: [call("list_chats"), chunk("Listed.")] }] };
    const on = agentDesk(script);
    const off = agentDesk(script, { deskTools: false });
    const pinnedNone = agentDesk(script, { pinned: [] });
    for (const fake of [on, off, pinnedNone]) {
      fake.send("List the chats.");
      await fake.idle();
    }
    expect(on.dataOf(on.thread, "tool.ended")).toMatchObject([{ status: "completed" }]);
    for (const fake of [off, pinnedNone]) {
      expect(fake.received().find((message) => message.method === "session/new")!.params.mcpServers).toEqual([]);
      expect(fake.answers()).toEqual([{ method: "tools/call", error: { message: "Error: the session gave no MCP server" } }]);
      expect(fake.dataOf(fake.thread, "tool.started")).toEqual([]);
      expect(fake.dataOf(fake.thread, "execution.ended")).toMatchObject([{ outcome: "done" }]);
    }
  });

  test("a call the agent leaves running ends with its turn, and Stop ends one that waits", async () => {
    const left = agentDesk({ prompts: [{ steps: [
      call("start_chat", { task: "Slow task." }),
      call("read_chat", { chat: "$chat", wait: true }, { noWait: true }),
      { sleep: 100 },
      chunk("Not waiting."),
    ] }] });
    left.send("Start a slow chat.");
    await left.idle();
    const reading = `${left.execution()}/desk-2`;
    expect(left.dataOf(left.thread, "tool.ended").find((ended) => ended.callId === reading)).toMatchObject({ status: "aborted", output: "Fake agent ended its turn before this returned." });
    expect(left.dataOf(left.thread, "execution.ended")).toMatchObject([{ outcome: "done" }]);
    const child = childId(left.thread, left.execution(), `${left.execution()}/desk-1`);
    // The chat it started goes on by itself.
    await left.idle(child);
    expect(left.dataOf(child, "execution.ended")).toMatchObject([{ outcome: "done" }]);

    const stopped = agentDesk({ cancelDelayMs: 10, prompts: [{ steps: [call("start_chat", { task: "Slow task." }), call("read_chat", { chat: "$chat", wait: true })] }] });
    stopped.send("Start a slow chat and wait.");
    await until(() => stopped.dataOf(stopped.thread, "tool.started").length === 2);
    expect(await stopped.replies.stop(stopped.thread)).toBe(true);
    expect(stopped.dataOf(stopped.thread, "execution.ended")).toMatchObject([{ outcome: "stopped" }]);
    expect(stopped.dataOf(stopped.thread, "tool.ended")[1]).toMatchObject({ callId: `${stopped.execution()}/desk-2`, status: "aborted" });
    await stopped.idle(childId(stopped.thread, stopped.execution(), `${stopped.execution()}/desk-1`));
  });

  test("a call the agent leaves waiting on desk's card ends with its turn, and the agent gets that end", async () => {
    // The list first, so the server is up and the card shows well before the turn ends.
    const fake = agentDesk({ prompts: [{ steps: [
      { mcp: { method: "tools/list" } },
      call("remember", { text: "Tests run with bun test." }, { noWait: true }),
      { sleep: 200 },
      chunk("Not waiting."),
    ] }] });
    fake.send("Remember that the tests run with bun test.");
    await until(() => fake.dataOf(fake.thread, "perm.asked").length === 1);
    await fake.idle();
    const abandoned = "Fake agent ended its turn before this returned.";
    expect(fake.dataOf(fake.thread, "tool.ended")).toMatchObject([{ callId: `${fake.execution()}/desk-1`, status: "aborted", output: abandoned }]);
    const [ask] = fake.dataOf(fake.thread, "perm.asked");
    expect(fake.dataOf(fake.thread, "perm.answered")).toEqual([{ askId: ask.askId, decision: "cancelled" }]);
    await until(() => fake.answers().length === 2);
    expect(fake.answers()[1]).toEqual({ method: "tools/call", result: { content: [{ type: "text", text: abandoned }], isError: true } });
    // The card closed with the call, so a late answer saves nothing.
    expect(fake.replies.answer(fake.thread, ask.askId, "allow_once")).toBe("closed");
    expect(listMemories(db)).toEqual([]);
  });
});
