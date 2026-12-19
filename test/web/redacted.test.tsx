// A browser that is open when a redaction happens receives only event.redacted,
// so it must blank its own copies of the target and its tool call's partner.
import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const command = "echo sk-test-123";

// A thread that ran one command printing a secret, built in log order: the
// store drops an event older than one it holds.
function ranCommand() {
  const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
  const question = event("msg.user", { text: "print my key sk-test-123", clientId: "c1" });
  const executionStarted = event("execution.started", { executionId: "x1" });
  const call = { type: "tool_use", id: "call1", name: "run_command", input: { command } };
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage });
  const started = event("tool.started", { executionId: "x1", callId: "call1", name: "run_command", input: { command }, title: `run ${command}`, kind: "execute" });
  const display = { type: "command", command, exitCode: 0, stdout: "sk-test-123\n", stderr: "" };
  const ended = event("tool.ended", { executionId: "x1", callId: "call1", status: "completed", output: "Exit code 0.\n\nstdout:\nsk-test-123", ms: 5, display });
  const events = [created, question, executionStarted, reply, started, ended, event("execution.ended", { executionId: "x1", outcome: "done" })];
  return { events, question, reply, started, ended };
}

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return store;
}

const held = (store: ReturnType<typeof createStore>, id: string) => store.get().events.get("t1")!.find((each) => each.id === id)!.data as any;

test("a redacted message shows [redacted] and its text is gone from the page", () => {
  const { events, question } = ranCommand();
  const store = storeWith([...events, event("event.redacted", { target: question.id, reason: "a key" })]);
  (globalThis as any).location = { hash: "#t-t1" };
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("[redacted]");
  expect(html).not.toContain("print my key");
});

test("redacting a tool call blanks its input in the reply too, and its result's display", () => {
  const { events, reply, started, ended } = ranCommand();
  const store = storeWith([...events, event("event.redacted", { target: started.id, reason: "a key" })]);
  expect(held(store, started.id)).toMatchObject({ title: "[redacted]", input: {} });
  expect(held(store, reply.id).content[0].input).toEqual({});
  expect(held(store, ended.id).display).toBeUndefined();
  expect(JSON.stringify(store.get().events.get("t1"))).not.toContain(command);
});

test("redacting a tool's output blanks the output and its display", () => {
  const { events, ended } = ranCommand();
  const store = storeWith([...events, event("event.redacted", { target: ended.id, reason: "a key" })]);
  expect(held(store, ended.id)).toEqual({ executionId: "x1", callId: "call1", status: "completed", output: "[redacted]", ms: 5 });
});

test("a redaction that names an event this browser doesn't hold changes nothing", () => {
  const { events } = ranCommand();
  const store = storeWith(events);
  store.apply({ type: "synced", cursor: 0 });
  const before = store.get().events.get("t1");
  store.apply({ type: "event", event: event("event.redacted", { target: "elsewhere", reason: "" }) });
  expect(store.get().events.get("t1")!.slice(0, -1)).toEqual(before!);
});

test("redacting a tool call blanks the command its approval card shows", () => {
  const { events, started } = ranCommand();
  const asks = [command, "network"];
  const asked = event("perm.asked", { executionId: "x1", callId: "call1", askId: "k1", tool: "run_command", reason: "Network.", summary: command, asks });
  const answered = event("perm.answered", { askId: "k1", decision: "allow_once" });
  const store = storeWith([...events.slice(0, 5), asked, answered, ...events.slice(5)]);
  store.apply({ type: "event", event: event("event.redacted", { target: started.id, reason: "a key" }) });
  (globalThis as any).location = { hash: "#t-t1" };
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("<pre>[redacted]</pre>");
  expect(html).not.toContain(command);
  expect(JSON.stringify(store.get().events.get("t1"))).not.toContain(command);
});
