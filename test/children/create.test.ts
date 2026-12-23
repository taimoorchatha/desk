// start_chat's new chat: what it is given, the ask for a folder outside, the refusals.
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createChild, taskText } from "../../src/children/create.ts";
import { config } from "../../src/config.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { childId } from "../../src/store/lineage.ts";
import type { OwnerAsk } from "../../src/types.ts";
import { childDesk, tempFolders } from "./kit.ts";

const { ws, sub, elsewhere } = tempFolders();
const TASK = "Count the lines in README.md.\nThen say how many.";

test("a child pins the parent's tools and system byte for byte, gets desk's line and the task, and starts", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const started = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws));
  const chat = childId("a", "e-a", "call-1");
  expect(started).toEqual({ chat, title: "Count the lines in README.md.", line: expect.stringContaining(`Started chat "Count the lines in README.md." (id ${chat}) under this one, in ${ws}, on m (anthropic), budget 500k tokens.`) });
  const [[parent], [created]] = [desk.events("a", "thread.created"), desk.events(chat, "thread.created")];
  expect(JSON.stringify(created.tools)).toBe(JSON.stringify(parent.tools));
  expect(created).toMatchObject({ system: "sys-a", model: "m", effort: "medium", workspace: ws, parent: { thread: "a", by: "model", call: "call-1", execution: "e-a", depth: 1, budget: 500_000 } });
  expect(desk.events(chat, "msg.user")).toEqual([{ text: taskText("a", TASK), clientId: "task-call-1", from: { parent: { thread: "a", call: "call-1" } } }]);
  expect(taskText("a", "x")).toBe("[desk] Chat a started this chat and gave it the task below. Your last reply goes back to that chat as your report. The owner can read this chat and join in.\n\nx");
  expect(desk.started).toEqual([chat]);
});

test("a retried call finds the chat its first try made", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const first = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws));
  const again = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws));
  expect(again).toEqual(first);
  expect(desk.events(childId("a", "e-a", "call-1"), "thread.created")).toHaveLength(1);
});

test("in a subfolder no one is asked; outside, the owner is asked once with the task, and a no starts nothing", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const asked: OwnerAsk[] = [];
  const answers = [false, true];
  const ask = async (request: OwnerAsk) => (asked.push(request), answers.shift()!);
  const inSub = await createChild(desk.deps, { task: TASK, folder: "sub" }, desk.ctx("a", ws, { ask }));
  expect(asked).toEqual([]);
  expect(desk.events((inSub as { chat: string }).chat, "thread.created")[0].workspace).toBe(sub);

  const denied = await createChild(desk.deps, { task: TASK, folder: elsewhere, title: "Elsewhere" }, desk.ctx("a", ws, { ask, call: "call-2" }));
  expect(denied).toEqual({ refused: `No chat was started in ${elsewhere}: the owner didn't allow it (denied, stopped, or desk restarted while asking).` });
  expect(desk.events(childId("a", "e-a", "call-2"), "thread.created")).toEqual([]);
  const reason = `The model wants to start a chat that works in ${elsewhere}, outside this chat's folder ${ws}.`;
  expect(asked[0]).toEqual({ tool: "start_chat", reason, summary: `start chat "Elsewhere" on m, in ${elsewhere}\n\n${TASK}`, once: true });
  const allowed = await createChild(desk.deps, { task: TASK, folder: elsewhere }, desk.ctx("a", ws, { ask, call: "call-3" }));
  const [created] = desk.events((allowed as { chat: string }).chat, "thread.created");
  expect(created.workspace).toBe(elsewhere);
  // Made for another folder, so the prompt is composed for it, not copied.
  expect(created.system).not.toBe("sys-a");
  expect(created.system).toContain(`This chat started in the folder ${elsewhere}.`);
});

test("another listed model gets its own prompt and an effort it takes", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const started = await createChild(desk.deps, { task: TASK, model: "fake", budgetTokens: 20_000 }, desk.ctx("a", ws));
  const [created] = desk.events((started as { chat: string }).chat, "thread.created");
  expect(created).toMatchObject({ model: "fake", effort: "high", parent: { budget: 20_000 } });
  expect(created.system).toContain("You run on Fake (fake) from Anthropic.");
  const more = await createChild(desk.deps, { task: TASK, budgetTokens: 9_000_000 }, desk.ctx("a", ws, { call: "call-2" }));
  expect((more as { line: string }).line).toContain("budget 500k tokens");
});

test("each refusal says why in one line and writes nothing", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const peer = { message: "m1", kind: "send" as const, sender: "b", origin: "e-b", originThread: "b", hops: 1 };
  const refusals: [object, Partial<Parameters<typeof desk.ctx>[2]>, string][] = [
    [{}, { peer }, "Only the owner's own messages can start chats under this one."],
    [{ folder: "missing" }, {}, `${ws}/missing is not an existing folder. No chat was started.`],
    [{ model: "nope" }, {}, "anthropic doesn't list nope."],
    [{ model: "gpt", provider: "chatgpt" }, {}, 'A model can\'t start a chat on chatgpt while "Let ChatGPT chats run in the background" is off in Settings.'],
  ];
  for (const [input, ctx, refused] of refusals) {
    expect(await createChild(desk.deps, { task: TASK, ...input }, desk.ctx("a", ws, ctx))).toEqual({ refused });
  }
  expect(desk.started).toEqual([]);
});

test("a model can't start a chat on an agent, even one the model list shows", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const listed = await desk.deps.llm.listModels();
  desk.deps.llm.listModels = async () => [...listed, { id: "kiro", name: "Kiro", provider: "kiro", contextWindow: 1000, efforts: [] }];
  const threadsBefore = desk.db.query("SELECT id FROM threads").all();
  const started = await createChild(desk.deps, { task: TASK, provider: "kiro", model: "kiro" }, desk.ctx("a", ws));
  const refused = "A model can't start a chat on Kiro: it reports no tokens, so no budget can hold it, and it takes only the owner's messages.";
  expect(started).toEqual({ refused });
  expect(desk.db.query("SELECT id FROM threads").all()).toEqual(threadsBefore);
  expect(desk.started).toEqual([]);
});

// Issue #115: an agent chat starts children through desk's chat tools, and runs no model of desk's to pass on.
test("a chat on an agent starts its child on the owner's default model for new chats, unless it names one", async () => {
  const desk = childDesk();
  desk.chat("a", ws, { provider: "kiro", model: "kiro", effort: "medium" });
  const settingsFile = join(config.home, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ defaults: { model: "fake", effort: "low" } }));
  try {
    const started = (await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws))) as { chat: string; line: string };
    expect(started.line).toContain("on fake (anthropic)");
    const [created] = desk.events(started.chat, "thread.created");
    expect(created).toMatchObject({ model: "fake", effort: "low", parent: { thread: "a", by: "model", depth: 1 } });
    expect(created.provider).toBeUndefined();
    expect(created.system).toContain("You run on Fake (fake) from Anthropic.");
    const listed = await desk.deps.llm.listModels();
    desk.deps.llm.listModels = async () => [...listed, { id: "other", name: "Other", contextWindow: 1000, efforts: [] }];
    const named = (await createChild(desk.deps, { task: TASK, model: "other" }, desk.ctx("a", ws, { call: "call-2" }))) as { chat: string };
    expect(desk.events(named.chat, "thread.created")[0]).toMatchObject({ model: "other" });
    // A default no provider lists falls back to a listed model, as a new chat's does.
    writeFileSync(settingsFile, JSON.stringify({ defaults: { model: "gone" } }));
    const fellBack = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-3" }));
    expect(fellBack).toMatchObject({ line: expect.stringContaining("on fake (anthropic)") });
  } finally {
    rmSync(settingsFile, { force: true });
  }
});

test("an agent chat's child starts where a new chat would, for an owner with no Anthropic and no saved defaults", async () => {
  const desk = childDesk();
  desk.chat("a", ws, { provider: "kiro", model: "kiro", effort: "medium" });
  // As desk's connection lists them: the owner's endpoint, then the agents that are on.
  const gpt = (id: string) => ({ id, name: id, provider: "openai", contextWindow: 200_000, efforts: [] });
  desk.deps.llm.listModels = async () => [gpt("gpt-x"), gpt("gpt-y"), { id: "kiro", name: "Kiro", provider: "kiro", contextWindow: 0, efforts: [] }];
  const started = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws));
  expect(started).toMatchObject({ line: expect.stringContaining("on gpt-x (openai)") });
  expect(desk.events((started as { chat: string }).chat, "thread.created")[0]).toMatchObject({ model: "gpt-x", provider: "openai" });
  // A model named without its provider finds the provider that lists it.
  const named = await createChild(desk.deps, { task: TASK, model: "gpt-y" }, desk.ctx("a", ws, { call: "call-2" }));
  expect(named).toMatchObject({ line: expect.stringContaining("on gpt-y (openai)") });
  // Defaults that name an agent still start the child on one of desk's models.
  const settingsFile = join(config.home, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ defaults: { provider: "kiro", model: "kiro" } }));
  try {
    const onDesk = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-3" }));
    expect(onDesk).toMatchObject({ line: expect.stringContaining("on gpt-x (openai)") });
  } finally {
    rmSync(settingsFile, { force: true });
  }
});

test("the limits: depth, chats per chat and chats running at once in a family", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  desk.limits.children = { ...desk.limits.children, maxDepth: 1, maxPerChat: 2, maxLive: 1 };
  const first = (await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws))) as { chat: string };
  const live = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-2" }));
  expect(live).toEqual({ refused: "The chats models started in this family already run at the limit, 1 at once (limits.children.maxLive). Wait for one to finish." });
  desk.running.delete(first.chat);
  await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-3" }));
  desk.running.clear();
  const perChat = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-4" }));
  expect(perChat).toEqual({ refused: "This chat has already started as many chats as it may that aren't archived: 2 (limits.children.maxPerChat)." });
  // An archived chat no longer counts.
  desk.append({ thread: first.chat, type: "thread.archived", data: { archived: true } });
  expect(await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-5" }))).toHaveProperty("chat");
  desk.append({ thread: first.chat, type: "execution.started", data: { executionId: "e-c" } });
  const deep = await createChild(desk.deps, { task: TASK }, desk.ctx(first.chat, ws));
  expect(deep).toEqual({ refused: "Chats nest at most 1 deep, and this chat is 1 deep, so it can't start one under it." });
});

test("a follow-up goes to an idle chat this chat started that the owner hasn't joined", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  desk.chat("b", ws);
  const { chat } = (await createChild(desk.deps, { task: TASK, title: "Lines" }, desk.ctx("a", ws))) as { chat: string };
  const next = { task: "Now count words.", chat };
  expect(await createChild(desk.deps, next, desk.ctx("a", ws, { call: "call-2" }))).toEqual({ refused: `Chat ${chat} is still working. Read its reply with read_chat {wait: true}, then give it the next task.` });
  desk.running.clear();
  const given = await createChild(desk.deps, next, desk.ctx("a", ws, { call: "call-3" }));
  expect(given).toEqual({ chat, title: "Lines", line: `Gave chat "Lines" (id ${chat}) its next task. It works on its own. Read its reply with read_chat.` });
  expect(desk.events(chat, "msg.user").at(-1)).toEqual({ text: taskText("a", "Now count words."), clientId: "task-call-3", from: { parent: { thread: "a", call: "call-3" } } });
  expect(desk.started).toEqual([chat, chat]);
  expect(await createChild(desk.deps, next, desk.ctx("b", ws))).toEqual({ refused: `This chat didn't start chat ${chat}.` });
  desk.running.clear();
  desk.append({ thread: chat, type: "msg.user", data: { text: "I'll take it from here", clientId: "owner-1" } });
  expect(await createChild(desk.deps, next, desk.ctx("a", ws, { call: "call-4" }))).toEqual({ refused: `The owner took over chat ${chat}; message it with send_to_chat.` });
});

test("from a branch, a chat started before the fork belongs to the other branch; one started after, to no one here", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const content = [{ type: "tool_use", id: "call-1", name: "start_chat", input: {} }];
  desk.append({ thread: "a", type: "msg.user", data: { text: "go", clientId: "go" } });
  desk.append({ thread: "a", type: "msg.assistant", data: { executionId: "e-a", model: "m", content, stopReason: "tool_use", usage } });
  desk.append({ thread: "a", type: "tool.started", data: { executionId: "e-a", callId: "call-1", name: "start_chat", input: {}, title: "", kind: "other" } });
  const before = (await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws))) as { chat: string };
  desk.append({ thread: "a", type: "tool.ended", data: { executionId: "e-a", callId: "call-1", status: "completed", output: "", ms: 1 } });
  const ids = (type: string) => desk.deps.viewOf("a").filter((event) => event.type === type).map((event) => event.id);
  const branch = { chat: "a", from: "a", after: ids("msg.assistant")[0]!, through: ids("tool.ended")[0]!, how: "after" };
  desk.chat("ab", ws, { branch });
  const after = (await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-2" }))) as { chat: string };
  desk.running.clear();
  expect(await createChild(desk.deps, { task: "more", chat: before.chat }, desk.ctx("ab", ws))).toEqual({ refused: "That chat belongs to another branch of this chat; start a new one." });
  expect(await createChild(desk.deps, { task: "more", chat: after.chat }, desk.ctx("ab", ws))).toEqual({ refused: `This chat didn't start chat ${after.chat}.` });
});

test("a follow-up is refused at maxLive, once its budget is spent, and on ChatGPT with the background switch off", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  desk.limits.children = { ...desk.limits.children, maxLive: 1 };
  let backgroundOn = true;
  desk.deps.llm.backgroundRefusal = (provider: string) => (provider === "chatgpt" && !backgroundOn ? "off" : null);
  const first = (await createChild(desk.deps, { task: TASK, budgetTokens: 1000 }, desk.ctx("a", ws))) as { chat: string };
  desk.running.clear();
  const second = (await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws, { call: "call-2" }))) as { chat: string };
  const more = (call: string, chat: string) => createChild(desk.deps, { task: "more", chat }, desk.ctx("a", ws, { call }));
  expect(await more("call-3", first.chat)).toEqual({ refused: "The chats models started in this family already run at the limit, 1 at once (limits.children.maxLive). Wait for one to finish." });
  desk.running.clear();
  const usage = { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 };
  desk.append({ thread: first.chat, type: "msg.assistant", data: { executionId: "e-c", model: "m", content: [], stopReason: "end_turn", usage } });
  expect(await more("call-4", first.chat)).toEqual({ refused: `Chat ${first.chat} used its 1k-token budget; start a new chat for the next task.` });
  const gpt = (await createChild(desk.deps, { task: TASK, provider: "chatgpt", model: "gpt" }, desk.ctx("a", ws, { call: "call-5" }))) as { chat: string };
  desk.running.clear();
  backgroundOn = false;
  expect(await more("call-6", gpt.chat)).toEqual({ refused: 'A model can\'t start a chat on chatgpt while "Let ChatGPT chats run in the background" is off in Settings.' });
  expect(desk.started).toEqual([first.chat, second.chat, gpt.chat]);
});

test("a budgeted chat with nothing left starts no chat", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const { chat } = (await createChild(desk.deps, { task: TASK, budgetTokens: 1000 }, desk.ctx("a", ws))) as { chat: string };
  desk.append({ thread: chat, type: "execution.started", data: { executionId: "e-c" } });
  const usage = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 };
  desk.append({ thread: chat, type: "msg.assistant", data: { executionId: "e-c", model: "m", content: [], stopReason: "end_turn", usage } });
  expect(await createChild(desk.deps, { task: TASK }, desk.ctx(chat, ws))).toEqual({ refused: "This chat has used its token budget, so it has none to give a new chat." });
});

test("the limits are checked again after the owner's ask, and Stop during the model list starts nothing", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  desk.limits.children = { ...desk.limits.children, maxLive: 1 };
  let allow!: (yes: boolean) => void;
  const ask = () => new Promise<boolean>((resolve) => (allow = resolve));
  const outside = createChild(desk.deps, { task: TASK, folder: elsewhere }, desk.ctx("a", ws, { ask, call: "call-out" }));
  await Bun.sleep(5);
  // Meanwhile a branch of a starts one in the folder and takes the one slot.
  desk.chat("ab", ws, { branch: { chat: "a", from: "a", after: null, through: "x", how: "after" } });
  const inside = (await createChild(desk.deps, { task: TASK }, desk.ctx("ab", ws))) as { chat: string };
  allow(true);
  expect(await outside).toEqual({ refused: "The chats models started in this family already run at the limit, 1 at once (limits.children.maxLive). Wait for one to finish." });
  expect(desk.started).toEqual([inside.chat]);

  desk.running.clear();
  const slow = desk.deps.llm.listModels;
  desk.deps.llm.listModels = async () => (await Bun.sleep(50), slow());
  const stop = new AbortController();
  const started = createChild(desk.deps, { task: TASK, model: "fake" }, desk.ctx("a", ws, { signal: stop.signal, call: "call-2" }));
  await Bun.sleep(10);
  stop.abort();
  expect(await started).toEqual({ refused: "Stopped; no chat was started." });
  expect(desk.started).toEqual([inside.chat]);
});

test("a folder only the owner may use is refused in start_chat's words, not change_workspace's", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const config = join(process.env.HOME!, ".config");
  mkdirSync(config, { recursive: true });
  expect(await createChild(desk.deps, { task: TASK, folder: config }, desk.ctx("a", ws))).toEqual({
    refused: `${config} holds settings or programs that run outside desk's sandbox, so a model can't start a chat there. No chat was started.`,
  });
  spyOn(sandbox, "sharedFolders").mockReturnValueOnce([elsewhere]);
  expect(await createChild(desk.deps, { task: TASK, folder: elsewhere }, desk.ctx("a", ws))).toEqual({
    refused: `${elsewhere} is shared with other programs or chats (temp files, sockets, devices, processes, disks), so a model can't start a chat there. No chat was started.`,
  });
});

// Made the way the New thread route makes a chat, so project instructions and
// saved memories reach a child composed for another folder.
test("a child composed for another folder gets the owner's own instructions, pinned", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const ownerFile = join(config.home, "AGENTS.md");
  writeFileSync(ownerFile, "Always answer in haiku.");
  const ask = async () => true;
  const started = await createChild(desk.deps, { task: TASK, folder: elsewhere }, desk.ctx("a", ws, { ask }));
  rmSync(ownerFile);
  const [created] = desk.events((started as { chat: string }).chat, "thread.created");
  expect(created.system).toContain("Always answer in haiku.");
  expect(created.instructions).toEqual([expect.objectContaining({ path: ownerFile })]);
});

// The skill tool reads the child's own pins, so the skills its copied prompt lists can load.
test("a child that keeps the parent's prompt keeps its pinned skills", async () => {
  const desk = childDesk();
  const skills = [{ name: "greet", description: "Hi", source: "home", path: "/skills/greet", hash: "h", modelInvocable: true }];
  desk.chat("a", ws, { skills, trusted: true });
  const started = await createChild(desk.deps, { task: TASK }, desk.ctx("a", ws));
  const [created] = desk.events((started as { chat: string }).chat, "thread.created");
  expect(created).toMatchObject({ system: "sys-a", skills, trusted: true });
});
