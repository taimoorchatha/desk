import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";

// Server rendering runs no effects, so this checks what a thread looks like
// from the store alone; the status banner and sockets are out of scope.
let cursor = 0;
function event(type: string, data: unknown, parent?: string): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", parent, type, v: 1, at, epoch: 0, data, cursor };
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

function reply(executionId: string, text: string, parent: string): StoredEvent {
  const content = [{ type: "text", text, citations: null }];
  return event("msg.assistant", { executionId, model: "m", content, stopReason: "end_turn", usage }, parent);
}

function expectInOrder(html: string, parts: string[]) {
  const positions = parts.map((part) => html.indexOf(part));
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
}

test("a message stored mid-reply renders after that reply", () => {
  const first = event("msg.user", { text: "First question", clientId: "c1" });
  const html = render([
    created,
    first,
    event("execution.started", { executionId: "x1" }),
    event("msg.user", { text: "Sent while replying", clientId: "c2" }),
    reply("x1", "The answer", first.id),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
  ]);
  expectInOrder(html, ["First question", "The answer", "Sent while replying"]);
});

test("a failed reply's notice stays with its reply, after a message sent meanwhile is moved", () => {
  const first = event("msg.user", { text: "First question", clientId: "c1" });
  const html = render([
    created,
    first,
    event("execution.started", { executionId: "x1" }),
    event("msg.user", { text: "Sent while replying", clientId: "c2" }),
    reply("x1", "Half an answer", first.id),
    event("execution.ended", { executionId: "x1", outcome: "failed", error: "overloaded" }),
  ]);
  expectInOrder(html, ["First question", "Half an answer", "The reply failed: overloaded", "Sent while replying"]);
});

test("a failed reply with no message still shows its notice where it happened", () => {
  const html = render([
    created,
    event("msg.user", { text: "First question", clientId: "c1" }),
    event("execution.started", { executionId: "x1" }),
    event("execution.ended", { executionId: "x1", outcome: "failed", error: "overloaded" }),
    event("msg.user", { text: "Try again", clientId: "c2" }),
  ]);
  expectInOrder(html, ["First question", "The reply failed: overloaded", "Try again"]);
});

test("a failed follow-up with no reply shows its notice after the message it failed on", () => {
  const first = event("msg.user", { text: "First question", clientId: "c1" });
  const html = render([
    created,
    first,
    event("execution.started", { executionId: "x1" }),
    event("msg.user", { text: "Sent while replying", clientId: "c2" }),
    reply("x1", "The answer", first.id),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
    event("execution.started", { executionId: "x2" }),
    event("execution.ended", { executionId: "x2", outcome: "failed", error: "overloaded" }),
  ]);
  expectInOrder(html, ["First question", "The answer", "Sent while replying", "The reply failed: overloaded"]);
});

test("says when desk is restarting after a code change, and when that failed", () => {
  const store = createStore();
  store.apply({ type: "dev.restarting" });
  expect(renderToStaticMarkup(<App store={store} />)).toContain("desk is restarting after a code change");
  store.apply({ type: "dev.failed" });
  expect(renderToStaticMarkup(<App store={store} />)).toContain("desk failed to start after a code change; fix it and save");
});
