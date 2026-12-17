// One more event in a long, much-branched chat must not cost every branch its whole history again.
import { expect, test } from "bun:test";
import { switchersOf } from "../../src/web/packages/branches/switcher.tsx";
import { createStore } from "../../src/web/store.ts";
import { created, event, feed } from "./branches-kit.tsx";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const reply = (x: string, text: string) => ({ executionId: x, model: "m", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage });

// A chat of `pairs` question and answer pairs, and `branches` branches that each retry one question.
function longChat(pairs: number, branches: number) {
  const store = createStore();
  const events = [event("t1", "thread.created", created)];
  for (let i = 0; i < pairs; i++) {
    events.push(event("t1", "msg.user", { text: `question ${i}`, clientId: `c${i}` }, `q${i}`));
    events.push(event("t1", "execution.started", { executionId: `x${i}` }, `xs${i}`));
    events.push(event("t1", "msg.assistant", reply(`x${i}`, `answer ${i}`), `a${i}`));
    events.push(event("t1", "execution.ended", { executionId: `x${i}`, outcome: "done" }, `xe${i}`));
  }
  feed(store, events);
  store.apply({ type: "synced" } as any);
  for (let b = 0; b < branches; b++) {
    const at = Math.floor((b * pairs) / branches);
    const fork = { chat: "t1", from: "t1", after: `q${at}`, through: `q${at}`, how: "after" };
    feed(store, [event(`b${b}`, "thread.created", { ...created, branch: fork }), event(`b${b}`, "msg.user", { text: "again", clientId: `d${b}` }, `bq${b}`)]);
  }
  return store;
}

test("one more event in main costs far less than rebuilding every branch", () => {
  const store = longChat(1000, 50);
  switchersOf(store, "t1");
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    feed(store, [event("t1", "msg.user", { text: `later ${i}`, clientId: `l${i}` }, `lq${i}`)]);
    const started = performance.now();
    switchersOf(store, "t1");
    for (let b = 0; b < 50; b++) store.viewOf(`b${b}`);
    times.push(performance.now() - started);
  }
  console.log("ms per event:", times.map((t) => t.toFixed(1)).join(" "));
  expect(Math.min(...times)).toBeLessThan(40);
});

test("an event in a branch leaves the other branches' views as they were", () => {
  const store = longChat(200, 20);
  switchersOf(store, "t1");
  const before = store.viewOf("b3");
  feed(store, [event("b7", "msg.user", { text: "more", clientId: "m1" }, "m1")]);
  expect(store.viewOf("b3")).toBe(before);
});

test("an event in main after the fork point leaves a branch's view as it was, and a redaction does not", () => {
  const store = longChat(50, 5);
  const before = store.viewOf("b1");
  feed(store, [event("t1", "msg.user", { text: "later", clientId: "z" }, "z1")]);
  expect(store.viewOf("b1")).toBe(before);
  feed(store, [event("t1", "event.redacted", { target: "q0", secrets: [] } as any)]);
  expect(store.viewOf("b1")).not.toBe(before);
});
