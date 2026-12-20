// A started chat's token budget: its children spend from it, it stops once
// spent, and the owner's message lifts it.
import { expect, spyOn, test } from "bun:test";
import { BUDGET_NOTE, later } from "../../src/children/budget.ts";
import { createChildren, reportText } from "../../src/children/report.ts";
import { childDesk, tempFolders } from "./kit.ts";

const { ws } = tempFolders();
const tick = () => Bun.sleep(5);

function budgetDesk() {
  const desk = childDesk();
  const children = createChildren(desk.deps);
  desk.chat("a", ws);
  const spend = (thread: string, input: number) => {
    const usage = { input, output: 0, cacheRead: 0, cacheWrite: 0 };
    desk.append({ thread, type: "msg.assistant", data: { executionId: `e-${thread}`, model: "m", content: [{ type: "text", text: "so far" }], stopReason: "end_turn", usage } });
  };
  return { desk, children, spend };
}

test("a chat under a budgeted one gets what is left, and each stops at its own budget or its parent's", async () => {
  const { desk, children, spend } = budgetDesk();
  await children.startChat({ task: "big job", budgetTokens: 20_000 }, desk.ctx("a", ws));
  const chat = desk.started[0]!;
  desk.append({ thread: chat, type: "execution.started", data: { executionId: `e-${chat}` } });
  spend(chat, 12_000);
  await tick();
  expect(desk.stopped).toEqual([]);
  const started = await children.startChat({ task: "part" }, desk.ctx(chat, ws));
  expect(started.output).toContain("budget 8k tokens");
  const grandchild = desk.started[1]!;
  expect(desk.events(grandchild, "thread.created")[0].parent).toMatchObject({ depth: 2, budget: 8000 });

  // Past its own 8k, and with it its parent's 20k.
  spend(grandchild, 9_000);
  await tick();
  expect(desk.stopped).toEqual([grandchild, chat]);
  const note = `${BUDGET_NOTE} 20k-token budget chat a gave it. Send a message to go on; what you ask for yourself isn't counted.`;
  expect(desk.events(chat, "msg.system")).toEqual([{ text: note, shown: true }]);
  expect(desk.events(grandchild, "msg.system")[0].text).toContain(`8k-token budget chat ${chat} gave it.`);
  desk.append({ thread: chat, type: "execution.ended", data: { executionId: `e-${chat}`, outcome: "stopped" } });
  expect(reportText(desk.deps.viewOf(chat), chat, "big job")).toStartWith(`Reply from chat "big job" (${chat}): stopped at its budget, 1 step, 12k tokens`);
});

test("once the owner writes in the chat, its budget no longer applies", async () => {
  const { desk, children, spend } = budgetDesk();
  await children.startChat({ task: "job", budgetTokens: 1000 }, desk.ctx("a", ws));
  const chat = desk.started[0]!;
  desk.append({ thread: chat, type: "msg.user", data: { text: "keep going", clientId: "o" } });
  spend(chat, 5000);
  await tick();
  expect(desk.stopped).toEqual([]);
  expect(desk.events(chat, "msg.system")).toEqual([]);
});

test("a workflow agent stops at its own pinned budget, and a chat already stopped gets no second note", async () => {
  const { desk, spend } = budgetDesk();
  const parent = { thread: "a", by: "workflow", depth: 1, budget: 1000 };
  desk.append({ thread: "w", type: "thread.created", data: { title: "w", model: "m", effort: "medium", system: "", workspace: ws, parent } });
  desk.running.add("w");
  spend("w", 600);
  spend("w", 600);
  spend("w", 600);
  await tick();
  expect(desk.stopped).toEqual(["w"]);
  expect(desk.events("w", "msg.system")).toHaveLength(1);
});

test("a chat the owner took over spends nothing from the budget of the chat above it", async () => {
  const { desk, children, spend } = budgetDesk();
  await children.startChat({ task: "job", budgetTokens: 1000 }, desk.ctx("a", ws));
  const chat = desk.started[0]!;
  desk.append({ thread: chat, type: "execution.started", data: { executionId: `e-${chat}` } });
  await children.startChat({ task: "part" }, desk.ctx(chat, ws));
  const taken = desk.started[1]!;
  desk.running.delete(chat);
  desk.append({ thread: taken, type: "msg.user", data: { text: "let me drive", clientId: "o" } });
  spend(taken, 5000);
  await tick();
  expect(desk.stopped).toEqual([]);
  expect(desk.events(chat, "msg.system")).toEqual([]);
});

test("when the budgeted chat is idle, the note goes in each chat under it that desk stops", async () => {
  const { desk, children, spend } = budgetDesk();
  await children.startChat({ task: "job", budgetTokens: 1000 }, desk.ctx("a", ws));
  const chat = desk.started[0]!;
  desk.append({ thread: chat, type: "execution.started", data: { executionId: `e-${chat}` } });
  await children.startChat({ task: "part" }, desk.ctx(chat, ws));
  const under = desk.started[1]!;
  spend(chat, 600);
  desk.running.delete(chat);
  spend(under, 500);
  await tick();
  expect(desk.stopped).toEqual([under]);
  // The restart pass, a tick per chat, may find under idle and leave chat its finished note.
  expect(desk.events(chat, "msg.system").filter((note) => note.text.startsWith(BUDGET_NOTE))).toEqual([]);
  const note = `${BUDGET_NOTE} last of the 1k-token budget chat a gave chat ${chat}, which this chat works under. Send a message to go on; what you ask for yourself isn't counted.`;
  expect(desk.events(under, "msg.system")).toEqual([{ text: note, shown: true }]);
});

// A closed database at shutdown must not throw out of a timer, where no one
// catches it and, in a test run, it breaks the files that run after.
test("a check on the next tick logs its error instead of throwing it", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  later(() => {
    throw new Error("Cannot use a closed database");
  });
  await new Promise((done) => setTimeout(done, 5));
  expect(logged).toHaveBeenCalledWith("desk: a child-chat check failed", expect.any(Error));
  logged.mockRestore();
});
