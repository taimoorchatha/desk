// Redact in desk's right-click menu: each item opens the same reason and
// confirm card as the Redact button under the message or step.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ComponentType } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { buildMenu, type ItemRow, type Row } from "../../src/web/packages/context/build.ts";
import type { MenuTarget } from "../../src/web/packages/context/item.ts";
import { redaction } from "../../src/web/packages/safety/redact.tsx";
import { showPanel } from "../../src/web/packages/tangents/state.ts";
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

// The right-clicked mark: the element drawn for the message or step. The fake
// DOM has no contains(), so this stands in for it.
function markOf(element: any): Element {
  const contains = (node: any) => {
    for (let each = node; each; each = each.parentNode) if (each === element) return true;
    return false;
  };
  return { contains } as unknown as Element;
}

// Every element under root, root included, that matches.
function nodesOf(root: any, match: (node: any) => boolean, found: any[] = []): any[] {
  if (match(root)) found.push(root);
  for (const child of root.childNodes ?? []) nodesOf(child, match, found);
  return found;
}

// The first element whose class holds `name`, such as a message's or a step's.
const drawn = (root: any, name: string) => nodesOf(root, (node) => node.attributes?.class?.split(" ").includes(name))[0];

// The menu's rows for a right-click on `mark`, a message or a step of `thread`, as the context package builds them.
function menuOf(store: Store, target: MenuTarget, mark: any, thread = "t1"): ItemRow[] {
  const rows = buildMenu({ target, element: markOf(mark) }, { store, thread }, { items: redactMenu, commands: new Set(), bindings: [] });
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
    const rows = menuOf(store, { kind: "message", thread: "t1", event: question.id }, drawn(container, "turn-start"));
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
    await choose(menuOf(store, { kind: "message", thread: "t1", event: question.id }, drawn(container, "turn-start")), "Redact message…");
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
    await choose(menuOf(store, { kind: "message", thread: "t1", event: question.id }, drawn(container, "turn-start")), "Redact message…");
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
    const mark = drawn(container, "step-item");
    expect(titles(menuOf(store, step, mark))).toEqual([["Redact command…", null], ["Redact output…", null]]);
    await choose(menuOf(store, step, mark), "Redact command…");
    await confirm(container, "in the command");
    await choose(menuOf(store, step, mark), "Redact output…");
    await confirm(container, "in the output");
  });
  expect(posted).toEqual([
    { url: "/api/threads/t1/redact", body: { eventId: command.id, reason: "in the command" } },
    { url: "/api/threads/t1/redact", body: { eventId: output.id, reason: "in the output" } },
  ]);
});

test("a folded step's items say to open the steps, since its buttons aren't drawn", async () => {
  const { store, command } = printedSecret();
  await mounted(store, async (container) => {
    const rows = menuOf(store, { kind: "tool", thread: "t1", event: command.id }, drawn(container, "timeline"));
    const reason = "Open the steps to redact it.";
    expect(titles(rows)).toEqual([["Redact command…", reason], ["Redact output…", reason]]);
  });
});

test("a running step's items wait for it to finish", async () => {
  const { store, command } = printedSecret({ ended: false });
  await mounted(store, async (container) => {
    await openSteps(container);
    const rows = menuOf(store, { kind: "tool", thread: "t1", event: command.id }, drawn(container, "timeline"));
    const reason = "The step hasn't finished.";
    expect(titles(rows)).toEqual([["Redact command…", reason], ["Redact output…", reason]]);
  });
});

test("a step the tab doesn't hold gets no items", async () => {
  const { store } = printedSecret();
  expect(menuOf(store, { kind: "tool", thread: "t1", event: "not-a-step" }, {})).toEqual([]);
});

test("what is already redacted is offered no more", async () => {
  const { store, question, command, output } = printedSecret();
  store.apply({ type: "event", event: event("event.redacted", { target: question.id, reason: "" }) });
  store.apply({ type: "event", event: event("event.redacted", { target: output.id, reason: "" }) });
  await mounted(store, async (container) => {
    await openSteps(container);
    expect(menuOf(store, { kind: "message", thread: "t1", event: question.id }, drawn(container, "turn-start"))).toEqual([]);
    const step = menuOf(store, { kind: "tool", thread: "t1", event: command.id }, drawn(container, "step-item"));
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
    const t2 = dom.container.childNodes.find((section: any) => section.attributes.class === "t2");
    await choose(menuOf(store, { kind: "message", thread: "t2", event: question.id }, t2, "t2"), "Redact message…");
    const sections = propsOf(dom.container, (node) => node.tagName === "section").map((props) => props.className);
    const withForm = dom.container.childNodes.filter((section: any) => forms(section).length > 0).map((section: any) => section.attributes.class);
    expect(sections).toEqual(["t1", "t2"]);
    expect(withForm).toEqual(["t2"]);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

// A side question's message shows in its chat's "By the way" panel and in its
// own tab, both under the side question's thread, so the thread can't tell
// them apart: the card opens inside the right-clicked message.
test("the card opens under the right-clicked side question, not in the chat's panel", async () => {
  const created = { title: "New thread", model: "m", effort: "medium", system: "s" };
  const answer = (executionId: string, text: string) => ({ executionId, model: "m", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage });
  // In order, since an event's cursor is when it was made.
  const chat = [
    event("thread.created", created, "s1"),
    event("msg.user", { text: "main question", clientId: "c1" }, "s1"),
    event("execution.started", { executionId: "x1" }, "s1"),
    event("msg.assistant", answer("x1", "main answer"), "s1"),
    event("execution.ended", { executionId: "x1", outcome: "done" }, "s1"),
  ];
  const branch = { chat: "s1", from: "s1", after: chat[3]!.id, through: chat[4]!.id, how: "btw" };
  const sideThread = [
    event("thread.created", { ...created, kind: "btw", branch }, "b1"),
    event("msg.user", { text: "side question", clientId: "c2" }, "b1"),
    event("execution.started", { executionId: "xb" }, "b1"),
    event("msg.assistant", answer("xb", "side answer"), "b1"),
    event("execution.ended", { executionId: "xb", outcome: "done" }, "b1"),
  ];
  const side = sideThread[1]!;
  const store = createStore();
  for (const each of [...chat, ...sideThread]) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor } as any);
  // Pane L1 holds the chat with its panel on the side question, pane L2 the side question's own tab.
  const leaf = (id: string, thread: string) => ({ id, type: "leaf", tabs: [{ kind: "chat", thread }], active: 0 });
  const layout = { root: { id: "s", type: "split", direction: "row", ratio: 0.5, first: leaf("L1", "s1"), second: leaf("L2", "b1") }, main: "L1", focused: "L2" };
  (globalThis as any).localStorage = { getItem: (key: string) => (key === "desk.panes" ? JSON.stringify(layout) : null), setItem() {} };
  (globalThis as any).location = { hash: "#t-b1", pathname: "/", search: "" };
  // Only this test draws chat s1, so its panel can stay open after it.
  showPanel("s1", { topic: "b1" });
  // The panel places itself with querySelector, which the fake DOM lacks; nothing found is enough here.
  const probe = installDom();
  const fakeElement = Object.getPrototypeOf(probe.container);
  probe.uninstall();
  fakeElement.querySelector = () => null;
  const paneOf = (node: any): string => node.attributes?.["data-pane"] ?? (node.parentNode ? paneOf(node.parentNode) : "");
  const isPanel = (node: any): boolean => node.attributes?.class === "tangent-turn" || (node.parentNode ? isPanel(node.parentNode) : false);
  const placeOf = (node: any) => `${paneOf(node)}${isPanel(node) ? " (panel)" : ""}`;
  try {
    await mounted(store, async (container) => {
      const redactButtons = nodesOf(container, (node) => node.tagName === "button" && node.textContent === "Redact");
      expect(redactButtons.map(placeOf)).toContain("L1 (panel)");
      const isSideInTab = (node: any) => node.attributes?.class?.includes("turn-start") && node.textContent.includes("side question");
      const inTab = nodesOf(container, isSideInTab)[0];
      expect(paneOf(inTab)).toBe("L2");
      await choose(menuOf(store, { kind: "message", thread: "b1", event: side.id }, inTab, "b1"), "Redact message…");
      expect(nodesOf(container, (node) => node.tagName === "form").map(placeOf)).toEqual(["L2"]);
    });
  } finally {
    delete fakeElement.querySelector;
  }
});
