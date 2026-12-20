// The context menu's items for a message and a tool step, and the marks that
// let the menu find them. Offline, on the fake DOM; the items run through the
// same buildMenu the open menu uses.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactElement } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { chat } from "../../src/web/packages/chat.tsx";
import { buildMenu, type ItemRow } from "../../src/web/packages/context/build.ts";
import type { MenuTarget } from "../../src/web/packages/context/item.ts";
import { toolTimeline } from "../../src/web/packages/tools.tsx";
import { TabThreadContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let written: string[] = [];
beforeEach(() => {
  written = [];
  const clipboard = { writeText: (text: string) => (written.push(text), Promise.resolve()) };
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
});
afterEach(() => {
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
});

function event(type: string, data: unknown, cursor: number): StoredEvent {
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at: "0", epoch: 0, data, cursor };
}
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const user = event("msg.user", { text: "hello **there**" }, 1);
const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text: "# Title\n\n**bold**", citations: null }], stopReason: "end_turn", usage }, 2);
const shellStart = event("tool.started", { executionId: "x1", callId: "a", name: "run_command", input: { command: "ls -la" }, title: "run ls", kind: "execute" }, 3);
const shellEnd = event("tool.ended", { executionId: "x1", callId: "a", status: "completed", output: "total 0", ms: 1 }, 4);
const readStart = event("tool.started", { executionId: "x1", callId: "b", name: "read_file", input: { path: "a.md" }, title: "read a.md", kind: "read" }, 5);

const renderer = (name: string) => (chat.slots!["message.renderer"] as any[]).find((entry) => entry.type === name).render;
const Timeline = (toolTimeline.slots!["message.renderer"] as any).render;

function allNodes(node: any): any[] {
  return [node, ...(node.childNodes ?? []).flatMap(allNodes)];
}
const marks = (root: any) => allNodes(root).filter((node) => node.attributes?.["data-menu"]);
const propsOf = (node: any) => node[Object.keys(node).find((name) => name.startsWith("__reactProps"))!];

async function render(element: ReactElement, then: (container: any) => void | Promise<void>) {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(element));
    await then(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

test("a message carries its mark: the tab's thread, its event, and its actions inside", async () => {
  const Reply = renderer("msg.assistant");
  const User = renderer("msg.user");
  const inBranch = (child: ReactElement) => <TabThreadContext.Provider value="branch1">{child}</TabThreadContext.Provider>;
  await render(inBranch(<Reply event={reply} events={[user, reply]} />), (container) => {
    const [mark, ...others] = marks(container);
    expect(others).toEqual([]);
    expect(mark.attributes).toMatchObject({ "data-menu": "message", "data-thread": "branch1", "data-event": "e2" });
    expect(allNodes(mark).some((node) => node.attributes?.class?.includes("with-actions"))).toBe(true);
  });
  await render(<User event={user} events={[user]} />, (container) => {
    expect(marks(container)[0].attributes).toMatchObject({ "data-thread": "t1", "data-event": "e1" });
  });
});

test("a message from another chat has no mark, since desk draws none for it", async () => {
  const User = renderer("msg.user");
  const fromPeer = event("msg.user", { text: "hi", from: { thread: "t9", title: "x" } }, 1);
  await render(<User event={fromPeer} events={[fromPeer]} />, (container) => expect(marks(container)).toEqual([]));
});

test("each shown step carries a mark named by its tool.started, folded or open", async () => {
  const failed = event("tool.ended", { executionId: "x1", callId: "b", status: "error", output: "no", ms: 1 }, 6);
  const events = [shellStart, shellEnd, readStart, failed];
  await render(<Timeline event={shellStart} events={events} />, async (container) => {
    expect(marks(container).map((node) => node.attributes["data-event"])).toEqual(["e5"]);
    const fold = allNodes(container).find((node) => node.attributes?.class === "fold");
    await act(async () => propsOf(fold).onClick());
    const open = marks(container);
    expect(open.map((node) => node.attributes["data-event"])).toEqual(["e3", "e5"]);
    expect(open.every((node) => node.attributes["data-menu"] === "tool" && node.attributes["data-thread"] === "t1")).toBe(true);
  });
});

// The menu's rows for a right-click on one marked element, with a store that holds `events`.
function rowsFor(target: MenuTarget, events: StoredEvent[], element: object = {}): ItemRow[] {
  const store = { viewOf: () => events } as unknown as Store;
  const items = [...(chat.slots!["context.menu"] as any[]), ...(toolTimeline.slots!["context.menu"] as any[])];
  const rows = buildMenu({ target, element: element as Element }, { store, thread: "t1" }, { items, commands: new Set(), bindings: [] });
  return rows.filter((row): row is ItemRow => row.kind === "item");
}
const titles = (rows: ItemRow[]) => rows.map((row) => row.title);
const message = (event: StoredEvent): MenuTarget => ({ kind: "message", thread: "t1", event: event.id });
const tool = (event: StoredEvent): MenuTarget => ({ kind: "tool", thread: "t1", event: event.id });
const rowTitled = (rows: ItemRow[], title: string) => rows.find((row) => row.title === title)!;

// What the browser renders for a reply: its text, with a code block's label and
// button above the code. A hidden bar adds nothing to innerText, as in a browser.
type Part = string | { bar: string; style: { display: string } };
function renderedReply(parts: Part[]) {
  const bars = parts.filter((part): part is Exclude<Part, string> => typeof part !== "string");
  const isShown = (part: Part) => typeof part === "string" || part.style.display !== "none";
  const shown = () => parts.filter(isShown).map((part) => (typeof part === "string" ? part : part.bar)).join("");
  const body = { get innerText() { return shown(); }, querySelectorAll: () => bars };
  return { querySelector: (selector: string) => (selector === "[data-copy]" ? body : null), bars };
}
const barOf = (text: string): Part => ({ bar: text, style: { display: "" } });

test("a reply offers Copy and Copy as Markdown; your own message only Copy", () => {
  expect(titles(rowsFor(message(reply), [user, reply]))).toEqual(["Copy", "Copy as Markdown"]);
  expect(titles(rowsFor(message(user), [user, reply]))).toEqual(["Copy"]);
});

test("Copy writes the message as shown, inside the click, without a code block's label and button", () => {
  const element = renderedReply(["Title\n\n", barOf("sh\nCopy\n"), "ls -la\n\nbold"]);
  const rows = rowsFor(message(reply), [user, reply], element);
  void rowTitled(rows, "Copy").item.run!(rowTitled(rows, "Copy").ctx, "");
  expect(written).toEqual(["Title\n\nls -la\n\nbold"]);
  expect(element.bars.map((bar) => (bar as any).style.display)).toEqual([""]);
});

test("Copy keeps an earlier line that ends in Copy when the code block has no language", () => {
  const element = renderedReply(["To save it, press Copy\n\nthen:\n\n", barOf("Copy\n"), "ls"]);
  const rows = rowsFor(message(reply), [user, reply], element);
  void rowTitled(rows, "Copy").item.run!(rowTitled(rows, "Copy").ctx, "");
  expect(written).toEqual(["To save it, press Copy\n\nthen:\n\nls"]);
});

test("Copy as Markdown writes the reply's own Markdown, as its Copy button does, inside the click", () => {
  const rows = rowsFor(message(reply), [user, reply], renderedReply(["Title\n\nbold"]));
  const row = rowTitled(rows, "Copy as Markdown");
  void row.item.run!(row.ctx, "");
  expect(written).toEqual(["# Title\n\n**bold**"]);
});

test("Copy is disabled, with its reason, where the browser has no clipboard", () => {
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  const rows = rowsFor(message(reply), [user, reply]);
  expect(rows.map((row) => row.disabled)).toEqual(Array(2).fill("The browser allows copying only on https or localhost."));
});

test("a shell step copies its command; any other tool copies its input as JSON", () => {
  const events = [shellStart, shellEnd, readStart];
  const shell = rowsFor(tool(shellStart), events);
  expect(titles(shell)).toEqual(["Copy command", "Copy output"]);
  void rowTitled(shell, "Copy command").item.run!(rowTitled(shell, "Copy command").ctx, "");
  const other = rowsFor(tool(readStart), events);
  expect(titles(other)).toEqual(["Copy input", "Copy output"]);
  void rowTitled(other, "Copy input").item.run!(rowTitled(other, "Copy input").ctx, "");
  expect(written).toEqual(["ls -la", JSON.stringify({ path: "a.md" }, null, 2)]);
});

test("Copy output writes what the step's Copy button copies, and waits for a running step", () => {
  const events = [shellStart, shellEnd];
  const done = rowTitled(rowsFor(tool(shellStart), events), "Copy output");
  expect(done.disabled).toBeNull();
  void done.item.run!(done.ctx, "");
  expect(written).toEqual(["total 0"]);

  const running = rowTitled(rowsFor(tool(shellStart), [shellStart]), "Copy output");
  expect(running.disabled).toBe("The step hasn't finished.");
});

test("a step that isn't in the tab's view offers nothing to copy", () => {
  expect(rowsFor(tool(shellStart), [user, reply])).toEqual([]);
});

test("an older command event copies its stdout then stderr", () => {
  const display = { type: "command", command: "ls", stdout: "a.md\n", stderr: "ls: b: missing", exitCode: 1 };
  const ended = event("tool.ended", { executionId: "x1", callId: "a", status: "error", output: "x", ms: 1, display }, 4);
  const row = rowTitled(rowsFor(tool(shellStart), [shellStart, ended]), "Copy output");
  void row.item.run!(row.ctx, "");
  expect(written).toEqual(["a.md\n\nls: b: missing"]);
});

test("a reply's markdown is the message's text root, a direct child of .msg, so a selection in it can be quoted", async () => {
  const Reply = renderer("msg.assistant");
  await render(<Reply event={reply} events={[user, reply]} />, (container) => {
    const markdown = allNodes(container).find((node) => node.attributes?.class === "markdown");
    expect(markdown.attributes["data-copy"]).toBe("");
    expect(markdown.parentNode.attributes.class).toBe("msg");
  });
});
