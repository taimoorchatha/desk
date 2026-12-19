// start_chat and read_chat as a model calls them, on the real reply loop and
// the fake model (docs/spec/child-chats.md, CCF).
import { expect, test } from "bun:test";
import { childTools, readChatTool, startChatTool } from "../../src/children/tools.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { EventData, ToolCtx } from "../../src/types.ts";
import { peerDesk } from "../peers/desk.ts";
import { tempFolders } from "./kit.ts";

const { ws } = tempFolders();

test("both are built in, with their flags, and parse the model's input", () => {
  expect(childTools.every((tool) => builtinTools.includes(tool))).toBe(true);
  expect(startChatTool).toMatchObject({ kind: "other", parallel: false, checkpoint: false });
  expect(readChatTool).toMatchObject({ kind: "read", parallel: true });
  expect(() => startChatTool.parse({ task: "  " })).toThrow();
  expect(() => startChatTool.parse({ task: "x", budgetTokens: -5 })).toThrow();
  expect(() => readChatTool.parse({})).toThrow();
  const input = startChatTool.parse({ task: "Fix the upload test\nIt fails on Linux.", wait: true });
  expect(startChatTool.title(input)).toBe('start chat "Fix the upload test"');
  expect(startChatTool.title({ task: "next", chat: "c1" })).toBe("give chat c1 its next task");
  expect(readChatTool.title({ chat: "c1", wait: true })).toBe("wait for chat c1");
});

test("where no seam starts chats, each says so", async () => {
  const ctx: ToolCtx = { workspace: ws, thread: "a", signal: new AbortController().signal, seen: new Map() };
  expect(await startChatTool.run({ task: "x" }, ctx)).toEqual({ output: "Chats can't start chats from here.", isError: true });
  expect(await readChatTool.run({ chat: "c" }, ctx)).toEqual({ output: "Chats can't start chats from here.", isError: true });
});

test("a model starts a chat, the chat replies on its own, and the model reads the reply later", async () => {
  const parent: FakeTurn[] = [
    { text: "", toolCalls: [{ name: "start_chat", input: { task: "Count the lines", title: "Lines" } }] },
    { text: "started" },
  ];
  const child: FakeTurn[] = [{ text: "It has 42 lines." }];
  // The child pins its parent's system prompt; its task tells the two apart.
  const llm = createFakeLlm((req) => {
    const isChild = JSON.stringify(req.messages[0]).includes("started this chat and gave it the task below");
    return (isChild ? child : parent).shift() ?? { text: "ok" };
  });
  const desk = peerDesk({ llm });
  desk.chat("a", ws, "Parent");
  desk.say("a", "start one");
  await desk.until(() => desk.events("a", "msg.system").length === 1);
  await desk.allIdle("a");

  const id = desk.db.query<{ id: string }, []>("SELECT id FROM threads WHERE parent = 'a'").get()!.id;
  const [started] = desk.events("a", "tool.ended");
  expect(started.output).toStartWith(`Started chat "Lines" (id ${id}) under this one, in ${ws},`);
  // Nobody waited, so the parent got the ids-only note.
  expect(desk.events("a", "msg.system")[0].text).toBe(`[desk] Chat ${id}, which this chat started, finished its task (done). Read its reply with read_chat.`);

  parent.push({ text: "", toolCalls: [{ name: "read_chat", input: { chat: id } }] }, { text: "it has 42" });
  desk.say("a", "what did it find?");
  await desk.allIdle("a");
  const read = desk.events("a", "tool.ended")[1];
  expect(read.output).toStartWith(`Reply from chat "Lines" (${id}): done, 1 step,`);
  expect(read.output).toEndWith("\n\nIt has 42 lines.");

  // A restart names the same chat from the call alone.
  const call = desk.events("a", "tool.started")[0] as EventData["tool.started"];
  expect(startChatTool.onRestart!(call, "a")).toBe(`desk restarted before this call returned. If chat ${id} was started, it goes on by itself; read_chat says whether it was.`);
  const waited = { ...call, input: { task: "Count the lines", wait: true } };
  expect(startChatTool.onRestart!(waited, "a")).toBe(`desk restarted while this waited for chat ${id}. That chat goes on by itself; read its reply with read_chat.`);
  const followUp = { ...call, input: { task: "Again", chat: "c9", wait: true } };
  expect(startChatTool.onRestart!(followUp, "a")).toContain("waited for chat c9.");
  expect(readChatTool.onRestart!({ ...call, name: "read_chat", input: { chat: id, wait: true } }, "a")).toContain(`waited for chat ${id}.`);
});
