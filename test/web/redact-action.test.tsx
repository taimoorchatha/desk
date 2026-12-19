// The Redact action under messages and tool outputs, with its reason and confirm step.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

// A question, one command that printed a secret, and an answer quoting it.
function printedSecret() {
  const call = { type: "tool_use", id: "call1", name: "run_command", input: { command: "echo sk-test-123" } };
  const events = [
    event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" }),
    event("msg.user", { text: "print the key", clientId: "c1" }),
    event("execution.started", { executionId: "x1" }),
    event("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage }),
    event("tool.started", { executionId: "x1", callId: "call1", name: "run_command", input: call.input, title: "run echo", kind: "execute" }),
    event("tool.ended", { executionId: "x1", callId: "call1", status: "completed", output: "sk-test-123", ms: 1 }),
    event("msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text: "It printed sk-test-123", citations: null }], stopReason: "end_turn", usage }),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
  ];
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return { store, question: events[1]!, command: events[4]!, output: events[5]! };
}

const posted: { url: string; body: unknown }[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  posted.length = 0;
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.body) posted.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true }, { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

// The props React gave each element `match` picks, in document order.
function propsOf(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!]);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

const button = (text: string) => (node: any) => node.tagName === "button" && node.textContent === text;

async function mounted(store: Store, check: (container: any) => Promise<void>) {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

// Opens the confirm step of the nth action labelled `label`, types a reason and confirms.
async function redactNth(container: any, nth: number, reason: string, label = "Redact") {
  await act(async () => propsOf(container, button(label))[nth].onClick());
  await act(async () => propsOf(container, (node) => node.tagName === "input" && node.attributes.placeholder === "e.g. an API key leaked")[0].onChange({ target: { value: reason } }));
  await act(async () => propsOf(container, (node) => node.tagName === "form")[0].onSubmit({ preventDefault() {} }));
}

test("the question and the answer each offer Redact", () => {
  const html = renderToStaticMarkup(<App store={printedSecret().store} />);
  expect(html.match(/<button>Redact<\/button>/g)).toHaveLength(2);
});

test("redacting a message asks for a reason, then posts it with the message's id", async () => {
  const { store, question } = printedSecret();
  await mounted(store, async (container) => {
    await redactNth(container, 0, "a key leaked");
  });
  expect(posted).toEqual([{ url: "/api/threads/t1/redact", body: { eventId: question.id, reason: "a key leaked" } }]);
});

test("an opened tool step offers Redact for its output", async () => {
  const { store, output } = printedSecret();
  await mounted(store, async (container) => {
    await act(async () => propsOf(container, button("▸ Ran 1 step"))[0].onClick());
    await redactNth(container, 0, "", "Redact output");
  });
  expect(posted).toEqual([{ url: "/api/threads/t1/redact", body: { eventId: output.id, reason: "" } }]);
});

// A secret in a command is in the call's input, which redacting the output leaves.
test("an opened tool step offers Redact for its command", async () => {
  const { store, command } = printedSecret();
  await mounted(store, async (container) => {
    await act(async () => propsOf(container, button("▸ Ran 1 step"))[0].onClick());
    await redactNth(container, 0, "a key", "Redact command");
  });
  expect(posted).toEqual([{ url: "/api/threads/t1/redact", body: { eventId: command.id, reason: "a key" } }]);
});

test("once redacted, the message shows [redacted] and offers Redact no more", () => {
  const { store, question } = printedSecret();
  store.apply({ type: "event", event: event("event.redacted", { target: question.id, reason: "" }) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("[redacted]");
  expect(html.match(/<button>Redact<\/button>/g)).toHaveLength(1);
});

test("the confirm step says what redaction doesn't reach", async () => {
  const { store } = printedSecret();
  let said = "";
  await mounted(store, async (container) => {
    await act(async () => propsOf(container, button("Redact"))[0].onClick());
    said = propsOf(container, (node) => node.tagName === "form").length > 0 ? container.textContent : "";
  });
  expect(said).toContain("in this chat's log, on this page and in every later request to the model");
  expect(said).toContain("a message sent to or received from another chat, or a subtask's result sent to main (redact each copy too)");
  expect(said).toContain("files saved in checkpoints");
  expect(said).toContain("it says so only in its terminal");
});
