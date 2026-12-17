// What the tangent tests share: a chat with one answered turn, the topics
// that fork it, and a way to type into its composer.
import { act } from "react";
import { created, event, feed, propsOf } from "./branches-kit.tsx";
import type { Store } from "../../src/web/store.ts";

export { answerWith, browserOn, mount, requests } from "./branches-kit.tsx";
export { created, event, feed, propsOf };

// The panel's element, so a click lands on its buttons and not on the chat's own.
export function panelOf(page: any): any {
  let found: any;
  const walk = (node: any) => {
    if (!found && node.tagName === "aside") found = node;
    node.childNodes?.forEach(walk);
  };
  walk(page);
  return found;
}

export const clickIn = (root: any, text: string) =>
  act(async () => propsOf(root, (node: any) => node.tagName === "button" && node.textContent === text).onClick({ preventDefault() {}, metaKey: false, ctrlKey: false }));

const usage = { input: 300, output: 180, cacheRead: 52100, cacheWrite: 0 };
export const reply = (executionId: string, text: string) => ({ executionId, model: "m", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage });

// t1 holds one answered turn: the question q1 and the reply a1.
export function mainChat(store: Store) {
  feed(store, [
    event("t1", "thread.created", created, "e1"),
    event("t1", "msg.user", { text: "Pick a pet name", clientId: "c1" }, "q1"),
    event("t1", "execution.started", { executionId: "x1" }, "e3"),
    event("t1", "msg.assistant", reply("x1", "Rex is a fine name"), "a1"),
    event("t1", "execution.ended", { executionId: "x1", outcome: "done" }, "e5"),
  ]);
}

// A topic of t1 forked after a1: `how` is "btw" for a side question, "subtask" for a subtask.
export function topicStarted(store: Store, id: string, how: "btw" | "subtask", text: string, title = "New thread") {
  const branch = { chat: "t1", from: "t1", after: "a1", through: "e5", how, clientId: `c-${id}` };
  const kind = how === "btw" ? { kind: "btw" } : {};
  feed(store, [
    event(id, "thread.created", { ...created, title, branch, ...kind }),
    event(id, "msg.system", { text: "note" }),
    event(id, "msg.user", { text, clientId: `u-${id}` }),
  ]);
}

// The topic's reply, then the end of its execution.
export function topicAnswered(store: Store, id: string, text: string, outcome = "done") {
  feed(store, [
    event(id, "execution.started", { executionId: `x-${id}` }),
    event(id, "msg.assistant", reply(`x-${id}`, text)),
    event(id, "execution.ended", { executionId: `x-${id}`, outcome }),
  ]);
}

const textarea = (label: string) => (node: any) => node.tagName === "textarea" && node.attributes["aria-label"] === label;

// Types into the box with this aria-label and presses Enter.
export async function typeAndEnter(page: any, label: string, text: string) {
  await act(async () => propsOf(page, textarea(label)).onChange({ target: { value: text } }));
  const enter = { key: "Enter", shiftKey: false, altKey: false, nativeEvent: { isComposing: false }, preventDefault() {} };
  await act(async () => propsOf(page, textarea(label)).onKeyDown(enter));
}
