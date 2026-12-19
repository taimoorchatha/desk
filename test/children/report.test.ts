// What comes back from a started chat: the report, waiting for it, and the
// note in the parent when nobody waited.
import { expect, test } from "bun:test";
import { createChildren, reportText } from "../../src/children/report.ts";
import type { StoredEvent } from "../../src/types.ts";
import { childDesk, tempFolders } from "./kit.ts";

const { ws } = tempFolders();
const usage = { input: 1500, output: 500, cacheRead: 0, cacheWrite: 0 };
const tick = () => Bun.sleep(5);

async function family() {
  const desk = childDesk();
  const children = createChildren(desk.deps);
  desk.chat("a", ws);
  const ctx = desk.ctx("a", ws);
  const started = await children.startChat({ task: "Count lines", title: "Lines" }, ctx);
  const chat = started.output.match(/\(id (\S+)\)/)![1]!;
  const reply = (text: string) => desk.append({ thread: chat, type: "msg.assistant", data: { executionId: "e-c", model: "m", content: [{ type: "text", text }], stopReason: "end_turn", usage } });
  // As reply.ts does: the end is published, then the chat is released, unless it goes on.
  const end = (goesOn = false) => {
    desk.append({ thread: chat, type: "execution.ended", data: { executionId: "e-c", outcome: "done" } });
    if (!goesOn) desk.running.delete(chat);
  };
  return { desk, children, ctx, chat, reply, end };
}

test("read_chat says a running chat is still working, then gives its report once it is idle", async () => {
  const { desk, children, ctx, chat, reply, end } = await family();
  expect((await children.readChat({ chat }, ctx)).output).toBe(`Chat ${chat} is still working (step 1, 0 tokens so far).`);
  reply("It has 42 lines.");
  expect((await children.readChat({ chat }, ctx)).output).toBe(`Chat ${chat} is still working (step 2, 2k tokens so far).`);
  end();
  expect((await children.readChat({ chat }, ctx)).output).toBe(`Reply from chat "Lines" (${chat}): done, 1 step, 2k tokens\n\nIt has 42 lines.`);
  desk.chat("b", ws);
  expect(await children.readChat({ chat }, desk.ctx("b", ws))).toEqual({ output: `This chat didn't start chat ${chat}.`, isError: true });
});

test("a wait ends when the chat is idle a tick after its end, not when it goes on with a queued task", async () => {
  const { desk, children, chat, reply, end } = await family();
  let output = "";
  void children.readChat({ chat, wait: true }, desk.ctx("a", ws)).then((result) => (output = result.output));
  reply("first");
  end(true);
  await tick();
  expect(output).toBe("");
  reply("second");
  end();
  await tick();
  expect(output).toBe(`Reply from chat "Lines" (${chat}): done, 2 steps, 4k tokens\n\nsecond`);
  // The waiting call took the report, so the parent gets no note.
  expect(desk.events("a", "msg.system")).toEqual([]);
});

test("start_chat with wait returns the report; Stop ends the wait at once and leaves the chat running", async () => {
  const desk = childDesk();
  const children = createChildren(desk.deps);
  desk.chat("a", ws);
  const stop = new AbortController();
  const waited = children.startChat({ task: "Look", wait: true }, desk.ctx("a", ws, { signal: stop.signal }));
  await tick();
  stop.abort();
  const chat = desk.started[0]!;
  expect(await waited).toEqual({ output: `Stopped waiting. Chat ${chat} goes on unless the owner stopped it too; read its reply later with read_chat.` });
  expect(desk.running.has(chat)).toBe(true);
});

test("a drain of the chat ends a wait at once with a restart line, and leaves no note", async () => {
  const { desk, children, chat } = await family();
  let output = "";
  void children.readChat({ chat, wait: true }, desk.ctx("a", ws)).then((result) => (output = result.output));
  // As reply.ts's releaseDrained does: the execution stays open for the next desk.
  desk.append({ thread: chat, type: "execution.drained", data: { executionId: "e-c" } });
  desk.running.delete(chat);
  await tick();
  expect(output).toBe(`desk is restarting while this waits for chat ${chat}. That chat goes on after the restart; read its reply with read_chat.`);
  expect(desk.events("a", "msg.system")).toEqual([]);
});

test("a chat that goes idle with nobody waiting leaves one ids-only note in its parent per task", async () => {
  const { desk, chat, reply, end } = await family();
  reply("secret words");
  end();
  await tick();
  const note = `[desk] Chat ${chat}, which this chat started, finished its task (done). Read its reply with read_chat.`;
  expect(desk.events("a", "msg.system")).toEqual([{ text: note, shown: true }]);
  // Another chat's message runs it again; the task was reported already.
  desk.running.add(chat);
  end();
  await tick();
  expect(desk.events("a", "msg.system")).toHaveLength(1);
});

test("the report says how the chat ended, and says only that the owner joined if they did", () => {
  const at = (type: string, data: object) => ({ id: crypto.randomUUID(), type, data }) as StoredEvent;
  const task = at("msg.user", { text: "t", clientId: "t", from: { parent: { thread: "a", call: "c" } } });
  const said = at("msg.assistant", { content: [{ type: "text", text: "so far" }], usage });
  const ended = (data: object) => at("execution.ended", { executionId: "e", ...data });
  const cases: [object, string][] = [
    [{ outcome: "stopped" }, "stopped"],
    [{ outcome: "failed", error: "boom" }, "failed"],
    [{ outcome: "done", error: "step limit reached (100 steps)" }, "step limit"],
    [{ outcome: "cut" }, "cut off"],
  ];
  for (const [end, word] of cases) {
    expect(reportText([task, said, ended(end)], "c1", "T")).toBe(`Reply from chat "T" (c1): ${word}, 1 step, 2k tokens\n\nso far`);
  }
  const owner = at("msg.user", { text: "mine", clientId: "o" });
  expect(reportText([task, said, owner, ended({ outcome: "done" })], "c1", "T")).toBe("The owner joined chat c1 after your task, so its replies stay there. Ask the owner.");
});

test("the report leaves out an execution that answered another chat's message", async () => {
  const { desk, children, chat, reply, end } = await family();
  let output = "";
  void children.readChat({ chat, wait: true }, desk.ctx("a", ws)).then((result) => (output = result.output));
  reply("README has 42 lines.");
  end(true);
  // As reply.ts does: the chat stays running and takes in chat b's message.
  const peer = { message: "m1", kind: "ask", sender: "b", origin: "e-b", originThread: "b", hops: 1 };
  desk.append({ thread: chat, type: "msg.user", data: { text: "[desk] Chat b asks...", clientId: "peer-m1", from: { peer: "m1" } } });
  desk.append({ thread: chat, type: "execution.started", data: { executionId: "e-peer", peer } });
  desk.append({ thread: chat, type: "msg.assistant", data: { executionId: "e-peer", model: "m", content: [{ type: "text", text: "B's plan" }], stopReason: "end_turn", usage } });
  desk.append({ thread: chat, type: "execution.ended", data: { executionId: "e-peer", outcome: "stopped" } });
  desk.running.delete(chat);
  await tick();
  expect(output).toBe(`Reply from chat "Lines" (${chat}): done, 1 step, 2k tokens\n\nREADME has 42 lines.`);
});
