// What the chat says when a checkpoint left files out, or a step had none.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";

// The page globals App reads, set here so this file doesn't depend on which
// web test ran before it.
beforeEach(() => {
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
});
afterEach(() => {
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  delete (globalThis as any).location;
});

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `n${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const call = { type: "tool_use", id: "c1", name: "write_file", input: { path: "a", content: "b" } };

function chatWith(...checkpoints: [string, unknown][]) {
  const store = createStore();
  const events = [
    event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" }),
    event("msg.user", { text: "go", clientId: "c1" }),
    event("execution.started", { executionId: "x1" }),
    event("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage }),
    event("tool.started", { executionId: "x1", callId: "c1", name: "write_file", input: call.input, title: "write a", kind: "edit" }),
    ...checkpoints.map(([type, data]) => event(type, data)),
    event("tool.ended", { executionId: "x1", callId: "c1", status: "completed", output: "wrote", ms: 1 }),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
  ];
  for (const each of events) store.apply({ type: "event", event: each });
  return renderToStaticMarkup(<App store={store} />);
}

test("a checkpoint that left out unreadable files names them", () => {
  const html = chatWith(["checkpoint.created", { executionId: "x1", step: 1, commit: "abc", skipped: ["locked.key"] }]);
  expect(html).toContain("desk couldn&#x27;t read locked.key, so this checkpoint doesn&#x27;t hold it.");
});

test("a checkpoint that left out many files names a few and counts the rest", () => {
  const html = chatWith(["checkpoint.created", { executionId: "x1", step: 1, commit: "abc", skipped: ["a.key", "b.key"], skippedCount: 20000 }]);
  expect(html).toContain("desk couldn&#x27;t read a.key, b.key and 19998 more, so this checkpoint doesn&#x27;t hold them.");
});

test("a step with no snapshot says it can't be rewound, with the reason as text", () => {
  const html = chatWith(["checkpoint.failed", { executionId: "x1", step: 1, workspace: "/w", reason: "<b>git add failed</b>" }]);
  expect(html).toContain("so this step can&#x27;t be rewound: &lt;b&gt;git add failed&lt;/b&gt;");
});
