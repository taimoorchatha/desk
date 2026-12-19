// A tool step folds to one quiet line, and the rewind of the checkpoint taken
// before it is one of that line's actions, not a line of its own (TIGHT).
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { toolTimeline } from "../../src/web/packages/tools.tsx";
import { register, unregister } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

// One step that wrote a file, with the checkpoint taken before it.
function wroteFile(checkpoint: object): string {
  const call = { type: "tool_use", id: "call1", name: "write_file", input: { path: "notes.txt", content: "hi" } };
  const events = [
    event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" }),
    event("msg.user", { text: "write notes.txt", clientId: "c1" }),
    event("execution.started", { executionId: "x1" }),
    event("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage }),
    event("tool.started", { executionId: "x1", callId: "call1", name: "write_file", input: call.input, title: "write notes.txt", kind: "edit" }),
    event("checkpoint.created", { executionId: "x1", step: 1, commit: "abc", ...checkpoint }),
    event("tool.ended", { executionId: "x1", callId: "call1", status: "completed", output: "wrote", ms: 1 }),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
  ];
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  (globalThis as any).location = { hash: "#t-t1" };
  return renderToStaticMarkup(<App store={store} />);
}

test("a step's rewind is an action of its line, drawn once", () => {
  const html = wroteFile({});
  const line = html.slice(html.indexOf('<div class="step-line with-actions">'));
  expect(line).toStartWith('<div class="step-line with-actions"><button class="fold" aria-expanded="false">▸ Ran 1 step</button><div class="actions">');
  expect(line.slice(0, line.indexOf('class="more"'))).toContain("Rewind files to before this step");
  expect(html.match(/Rewind files to before this step/g)).toHaveLength(1);
});

test("what a checkpoint couldn't hold stays in view, outside any action row", () => {
  const html = wroteFile({ skipped: ["locked.db"] });
  expect(html).toContain('<div class="msg notice">desk couldn&#x27;t read locked.db, so this checkpoint doesn&#x27;t hold it.</div>');
});

// Each package can be turned off alone, so rewind can't count on the timeline drawing it.
test("with the timeline off, the checkpoint still offers its rewind", () => {
  unregister(toolTimeline.id);
  try {
    expect(wroteFile({})).toContain("Rewind files to before this step");
  } finally {
    register(toolTimeline);
  }
});

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/tools.css")).text();

test("the line's actions sit beside it, and a step's over the end of its title", () => {
  expect(css).toContain(".msg.timeline { margin-bottom: 8px; }");
  expect(css).toContain(".step-line.with-actions > :is(.actions, .more) { position: static;");
  expect(css).toContain(".step-item.with-actions > .actions { top: 0;");
});
