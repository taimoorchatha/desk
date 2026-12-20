// Redact in desk's right-click menu: each item opens the same reason and
// confirm card as the Redact button under the message or step.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ComponentType } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { buildMenu, type ItemRow, type Row } from "../../src/web/packages/context/build.ts";
import type { MenuTarget } from "../../src/web/packages/context/item.ts";
import { redaction } from "../../src/web/packages/safety/redact.tsx";
import { redactMenu } from "../../src/web/packages/safety/redact-menu.ts";
import { contributionsOf, type EventActionProps } from "../../src/web/slots.tsx";
import { createStore, StoreContext, TabThreadContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown, thread = "t1"): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

// A question and one command that printed a secret; `ended` false leaves the step running.
function printedSecret({ ended = true } = {}) {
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
  const kept = ended ? events : events.slice(0, 5);
  const store = createStore();
  for (const each of kept) store.apply({ type: "event", event: each });
  return { store, question: events[1]!, command: events[4]!, output: events[5]! };
}

let posted: { url: string; body: unknown }[] = [];
// What the redact route answers; fx1's 409 while a chat that copied the text runs, for one test.
let answer = () => Response.json({ ok: true });
const realFetch = globalThis.fetch;
beforeEach(() => {
  posted = [];
  answer = () => Response.json({ ok: true });
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/status") return Response.json({}, { status: 500 });
    if (!init?.body) return Response.json({ branches: [] });
    posted.push({ url, body: JSON.parse(String(init.body)) });
    return answer();
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

function propsOf(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!]);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

const forms = (container: any) => propsOf(container, (node) => node.tagName === "form");
const openSteps = (container: any) => act(async () => propsOf(container, (node) => node.tagName === "button" && node.attributes.class === "fold")[0].onClick());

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

// The menu's rows for a right-click on a message or a step of `thread`, as the context package builds them.
function menuOf(store: Store, target: MenuTarget, thread = "t1"): ItemRow[] {
  const rows = buildMenu({ target, element: {} as Element }, { store, thread }, { items: redactMenu, commands: new Set(), bindings: [] });
  return rows.filter((row: Row): row is ItemRow => row.kind === "item");
}

const titles = (rows: ItemRow[]) => rows.map((row) => [row.title, row.disabled]);
const choose = (rows: ItemRow[], title: string) => act(async () => void rows.find((row) => row.title === title)!.item.run!(rows[0]!.ctx, ""));

async function confirm(container: any, reason: string) {
  await act(async () => propsOf(container, (node) => node.tagName === "input" && node.attributes.placeholder === "e.g. an API key leaked")[0].onChange({ target: { value: reason } }));
  await act(async () => forms(container)[0].onSubmit({ preventDefault() {} }));
}

test("the redact package fills the context menu", () => {
  expect(redaction.slots!["context.menu"]).toBe(redactMenu);
  const ids = (contributionsOf("context.menu") as { id: string }[]).map((item) => item.id);
  expect(ids).toEqual(expect.arrayContaining(["redact.message", "redact.command", "redact.output"]));
});

test("Redact message… opens the message's own confirm card, which posts its id", async () => {
  const { store, question } = printedSecret();
  await mounted(store, async (container) => {
    const rows = menuOf(store, { kind: "message", thread: "t1", event: question.id });
    expect(titles(rows)).toEqual([["Redact message…", null]]);
    expect(rows[0]!.item.group).toBe("danger");
    expect(forms(container)).toHaveLength(0);
    await choose(rows, "Redact message…");
    expect(forms(container)).toHaveLength(1);
    await confirm(container, "a key leaked");
  });
  expect(posted).toEqual([{ url: "/api/threads/t1/redact", body: { eventId: question.id, reason: "a key leaked" } }]);
});

test("the card's Cancel after the menu opened it posts nothing", async () => {
  const { store, question } = printedSecret();
  await mounted(store, async (container) => {
    await choose(menuOf(store, { kind: "message", thread: "t1", event: question.id }), "Redact message…");
    await act(async () => propsOf(container, (node) => node.tagName === "button" && node.textContent === "Cancel")[0].onClick());
    expect(forms(container)).toHaveLength(0);
  });
  expect(posted).toEqual([]);
});

test("a refusal from the route shows in the card, as from the button", async () => {
  const { store, question } = printedSecret();
  answer = () => new Response("Stop the replies in the chats that copied this before redacting.", { status: 409 });
  let said = "";
  await mounted(store, async (container) => {
    await choose(menuOf(store, { kind: "message", thread: "t1", event: question.id }), "Redact message…");
    await confirm(container, "");
    said = propsOf(container, (node) => node.tagName === "p" && node.attributes.class === "error").length > 0 ? container.textContent : "";
  });
  expect(said).toContain("Stop the replies in the chats that copied this before redacting.");
});

test("an opened step's Redact command… and Redact output… each open their own card", async () => {
  const { store, command, output } = printedSecret();
  await mounted(store, async (container) => {
    await openSteps(container);
    const step: MenuTarget = { kind: "tool", thread: "t1", event: command.id };
    expect(titles(menuOf(store, step))).toEqual([["Redact command…", null], ["Redact output…", null]]);
    await choose(menuOf(store, step), "Redact command…");
    await confirm(container, "in the command");
    await choose(menuOf(store, step), "Redact output…");
    await confirm(container, "in the output");
  });
  expect(posted).toEqual([
    { url: "/api/threads/t1/redact", body: { eventId: command.id, reason: "in the command" } },
    { url: "/api/threads/t1/redact", body: { eventId: output.id, reason: "in the output" } },
  ]);
});

test("a folded step's items say to open the steps, since its buttons aren't drawn", async () => {
  const { store, command } = printedSecret();
  await mounted(store, async () => {
    const rows = menuOf(store, { kind: "tool", thread: "t1", event: command.id });
    const reason = "Open the steps to redact it.";
    expect(titles(rows)).toEqual([["Redact command…", reason], ["Redact output…", reason]]);
  });
});

test("a running step's items wait for it to finish", async () => {
  const { store, command } = printedSecret({ ended: false });
  await mounted(store, async (container) => {
    await openSteps(container);
    const rows = menuOf(store, { kind: "tool", thread: "t1", event: command.id });
    const reason = "The step hasn't finished.";
    expect(titles(rows)).toEqual([["Redact command…", reason], ["Redact output…", reason]]);
  });
});

test("a step the tab doesn't hold gets no items", async () => {
  const { store } = printedSecret();
  expect(menuOf(store, { kind: "tool", thread: "t1", event: "not-a-step" })).toEqual([]);
});

test("what is already redacted is offered no more", async () => {
  const { store, question, command, output } = printedSecret();
  store.apply({ type: "event", event: event("event.redacted", { target: question.id, reason: "" }) });
  store.apply({ type: "event", event: event("event.redacted", { target: output.id, reason: "" }) });
  await mounted(store, async (container) => {
    await openSteps(container);
    expect(menuOf(store, { kind: "message", thread: "t1", event: question.id })).toEqual([]);
    const step = menuOf(store, { kind: "tool", thread: "t1", event: command.id });
    expect(titles(step)).toEqual([["Redact command…", null]]);
  });
});

// One event shows in the tab of every branch that inherits it; the menu opens
// the card in the tab that was right-clicked.
test("the card opens in the right-clicked tab when two tabs draw the event", async () => {
  const { store, question } = printedSecret();
  const Action = (redaction.slots!["event.action"] as { render: ComponentType<EventActionProps> }).render;
  const events = store.viewOf("t1");
  const inTab = (tab: string) => (
    <TabThreadContext.Provider value={tab}>
      <section className={tab}>
        <Action event={question} events={events} />
      </section>
    </TabThreadContext.Provider>
  );
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<StoreContext.Provider value={store}>{inTab("t1")}{inTab("t2")}</StoreContext.Provider>));
    await choose(menuOf(store, { kind: "message", thread: "t2", event: question.id }, "t2"), "Redact message…");
    const sections = propsOf(dom.container, (node) => node.tagName === "section").map((props) => props.className);
    const withForm = dom.container.childNodes.filter((section: any) => forms(section).length > 0).map((section: any) => section.attributes.class);
    expect(sections).toEqual(["t1", "t2"]);
    expect(withForm).toEqual(["t2"]);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
