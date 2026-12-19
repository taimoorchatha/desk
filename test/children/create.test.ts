// start_chat's new chat: what it is given, the ask for a folder outside, the refusals.
import { expect, test } from "bun:test";
import { createChild, taskText } from "../../src/children/create.ts";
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
