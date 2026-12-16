import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";

// Server rendering runs no effects, so this checks what a thread looks like
// from the store alone; the status banner and sockets are out of scope.
let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

function render(events: StoredEvent[], live?: string): string {
  const store = createStore();
  for (const e of events) store.apply({ type: "event", event: e });
  if (live !== undefined) store.apply({ type: "live.text", thread: "t1", executionId: "x9", delta: live });
  (globalThis as any).location = { hash: "#t-t1" };
  return renderToStaticMarkup(<App store={store} />);
}

const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

test("shows user text and assistant text blocks, never thinking", () => {
  const html = render([
    created,
    event("msg.user", { text: "Hi <b>there</b>", clientId: "c1" }),
    event("msg.assistant", {
      executionId: "x1",
      model: "m",
      content: [
        { type: "thinking", thinking: "secret plan", signature: "sig" },
        { type: "text", text: "**Hello**", citations: null },
      ],
      stopReason: "end_turn",
      usage,
    }),
  ]);
  expect(html).toContain("Hi &lt;b&gt;there&lt;/b&gt;");
  expect(html).toContain("<strong>Hello</strong>");
  expect(html).not.toContain("secret plan");
});

test("labels an untitled thread with its first message", () => {
  const html = render([created, event("msg.user", { text: "Plan my week", clientId: "c1" })]);
  expect(html).toContain(">Plan my week</a>");
});

test("shows a refusal notice and a failed-reply notice", () => {
  const refusal = { executionId: "x1", model: "m", content: [], stopReason: "refusal", usage };
  const html = render([
    created,
    event("msg.assistant", refusal),
    event("execution.ended", { executionId: "x2", outcome: "failed", error: "overloaded" }),
  ]);
  expect(html).toContain("declined to answer");
  expect(html).toContain("The reply failed: overloaded");
});

test("shows streaming text while a reply runs", () => {
  const html = render([created, event("execution.started", { executionId: "x9" })], "Typing so");
  expect(html).toContain("Typing so");
  expect(html).toContain('class="caret"');
  expect(html).toContain('class="running"');
});
