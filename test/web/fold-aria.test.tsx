import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(type: string, data: unknown, parent?: string): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", parent, type, v: 1, at, epoch: 0, data, cursor };
}

// A screen reader hears a fold button's state only from aria-expanded.
test("the tool fold button says it is collapsed", () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const created = event("thread.created", { title: "T", model: "m", effort: "medium", system: "s" });
  const question = event("msg.user", { text: "Read", clientId: "c1" });
  const run = event("execution.started", { executionId: "x1" });
  const content = [{ type: "tool_use", id: "a", name: "read_file", input: {} }];
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content, stopReason: "tool_use", usage }, question.id);
  const started = event("tool.started", { executionId: "x1", callId: "a", name: "read_file", input: {}, title: "read a.md", kind: "read" });
  const ended = event("tool.ended", { executionId: "x1", callId: "a", status: "completed", output: "text", ms: 1 });
  const answer = { executionId: "x1", model: "m", content: [{ type: "text", text: "Done", citations: null }], stopReason: "end_turn", usage };
  const events = [created, question, run, reply, started, ended, event("msg.assistant", answer, ended.id)];
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  (globalThis as any).location = { hash: "#t-t1" };
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toMatch(/<button class="fold" aria-expanded="false"/);
});
