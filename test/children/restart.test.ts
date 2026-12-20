// The restart pass, which triages what a restart cut short, runs on desk's
// first event, the owner's first message included, so it must never hold
// the event loop for long however much history the chats have (invariant 5).
import { expect, test } from "bun:test";
import { createChildren } from "../../src/children/report.ts";
import { appendEvent } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { Llm } from "../../src/types.ts";
import { childDesk, tempFolders } from "./kit.ts";

const { ws } = tempFolders();
const PARENTS = 10;
const CHILDREN = 10;
const PARENT_STEPS = 1000;
const CHILD_STEPS = 50;
const usage = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 };
const output = "x".repeat(2000);

// Finished children, each reported as a note, a triage or a waiting call's
// result, under parents whose own steps keep going after the tasks.
function bigLog() {
  const desk = childDesk();
  const tools = toApiTools(builtinTools);
  const add = (thread: string, type: string, data: object) => appendEvent(desk.db, "node-a", { tick: () => `${String(Date.now()).padStart(13, "0")}-000000` }, { thread, type, data });
  const build = () => {
    for (let p = 0; p < PARENTS; p++) {
      const parent = `p${p}`;
      add(parent, "thread.created", { title: parent, model: "m", effort: "medium", system: "s", workspace: ws, tools });
      for (let c = 0; c < CHILDREN; c++) {
        const child = `p${p}c${c}`;
        add(child, "thread.created", { title: child, model: "m", effort: "medium", system: "s", workspace: ws, tools, parent: { thread: parent, by: "model", call: `call-${c}`, execution: "e", depth: 1, budget: 500000 } });
        const task = add(child, "msg.user", { text: "task", clientId: `t-${child}`, from: { parent: { thread: parent, call: `call-${c}` } } });
        add(child, "execution.started", { executionId: `x-${child}` });
        for (let s = 0; s < CHILD_STEPS; s++) add(child, "msg.assistant", { executionId: `x-${child}`, model: "m", content: [{ type: "text", text: output }], stopReason: "end_turn", usage });
        add(child, "execution.ended", { executionId: `x-${child}`, outcome: "done" });
        const how = c % 3;
        if (how === 0) add(parent, "msg.system", { text: `[desk] Chat ${child}, which this chat started, finished its task (done). Read its reply with read_chat.`, shown: true });
        if (how === 1) add(parent, "child.triaged", { child, task: task.id, choice: "note", by: "setting" });
        if (how === 2) add(parent, "tool.ended", { executionId: `e${p}`, callId: `call-${c}`, output: `Reply from chat "${child}" (${child}): done, 50 steps\n\n${output}`, status: "completed" });
      }
      for (let i = 0; i < PARENT_STEPS; i++) add(parent, "tool.ended", { executionId: `e${p}-${i}`, callId: `c${i}`, output, status: "completed" });
    }
  };
  desk.db.transaction(build).immediate();
  return desk;
}

test("on the first event after a restart, no tick of the pass holds the loop, and it calls no model", async () => {
  const desk = bigLog();
  const calls: string[] = [];
  const llm = { listModels: async () => [], stream: async () => (calls.push("x"), Promise.reject(new Error("no"))) } as unknown as Llm;
  createChildren({ ...desk.deps, llm });

  const before = performance.now();
  desk.append({ thread: "p0", type: "thread.renamed", data: { title: "first" } });
  const held = await new Promise<number>((resolve) => setTimeout(() => resolve(performance.now() - before), 0));
  await Bun.sleep(200);
  expect(calls).toEqual([]);
  expect(desk.events("p0", "msg.system").length + desk.events("p0", "child.triaged").length).toBe(7);
  expect(held).toBeLessThan(50);
});
