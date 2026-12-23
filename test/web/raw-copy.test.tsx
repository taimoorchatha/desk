// Copy as Markdown and Show raw (#116), on the fake DOM: a reply copies its
// source with its table, list and code block, and the raw view shows a
// message's source as text in a <pre>, never as HTML.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, type ReactElement } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { chat } from "../../src/web/packages/chat.tsx";
import { ImportedMessage } from "../../src/web/packages/import/message.tsx";
import { register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { installDom } from "./dom.ts";

// A reply's code-block bar is the chat package's slot, so the package is on.
let isOurs = false;
beforeAll(() => {
  isOurs = !registeredIds().includes(chat.id);
  if (isOurs) register(chat);
});
afterAll(() => {
  if (isOurs) unregister(chat.id);
});

let copied: string[] = [];
beforeEach(() => {
  copied = [];
  const clipboard = { writeText: async (text: string) => void copied.push(text) };
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
});
afterEach(() => {
  delete (navigator as any).clipboard;
});

function event(type: string, data: unknown, cursor: number): StoredEvent {
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at: "0", epoch: 0, data, cursor };
}
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const SOURCE = "| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- [link](https://example.com)\n\n```ts\nconst x = 1;\n```\n\n<b>bold</b><script>alert(1)</script>";
const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text: SOURCE, citations: null }], stopReason: "end_turn", usage }, 2);
const user = event("msg.user", { text: "Hi <img src=x onerror=alert(1)> **there**", clientId: "c1" }, 1);
const renderer = (name: string) => (chat.slots!["message.renderer"] as any[]).find((entry) => entry.type === name).render;

function allNodes(node: any): any[] {
  return [node, ...(node.childNodes ?? []).flatMap(allNodes)];
}
const buttons = (root: any, text: string) => allNodes(root).filter((node) => node.nodeName === "BUTTON" && node.textContent === text);
const tags = (root: any) => new Set(allNodes(root).map((node) => node.nodeName));
const click = (node: any, e?: unknown) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!].onClick(e);

async function render(element: ReactElement, then: (container: any) => Promise<void>) {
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

test("a reply's Copy as Markdown writes its source: the table, the list, the link and the fence", async () => {
  const Reply = renderer("msg.assistant");
  await render(<Reply event={reply} events={[reply]} />, async (container) => {
    await act(async () => click(buttons(container, "Copy as Markdown")[0]));
    expect(copied).toEqual([SOURCE]);
  });
});

test("a reply's Copy writes the text as shown, read from its message", async () => {
  const Reply = renderer("msg.assistant");
  await render(<Reply event={reply} events={[reply]} />, async (container) => {
    const mark = allNodes(container).find((node) => node.attributes?.["data-menu"] === "message");
    const body = { innerText: "a b\n1 2\none\nlink", querySelectorAll: () => [] };
    mark.querySelector = (selector: string) => (selector === "[data-copy]" ? body : null);
    // The reply's own Copy, not its code block's, which comes first.
    const copy = buttons(container, "Copy").at(-1);
    await act(async () => click(copy, { currentTarget: copy }));
    expect(copied).toEqual(["a b\n1 2\none\nlink"]);
  });
});

test("Show raw on a reply shows its source in a <pre>, with no element made from it", async () => {
  const Reply = renderer("msg.assistant");
  await render(<Reply event={reply} events={[reply]} />, async (container) => {
    expect(tags(container).has("TABLE")).toBe(true);
    await act(async () => click(buttons(container, "Show raw")[0]));
    const pre = allNodes(container).find((node) => node.attributes?.class === "raw-text");
    expect(pre.nodeName).toBe("PRE");
    expect(pre.childNodes.map((node: any) => node.nodeName)).toEqual(["#text"]);
    expect(pre.textContent).toBe(SOURCE);
    for (const tag of ["TABLE", "UL", "A", "B", "SCRIPT"]) expect(tags(container).has(tag)).toBe(false);
    expect(buttons(container, "Hide raw")[0].attributes["aria-pressed"]).toBe("true");
    await act(async () => click(buttons(container, "Hide raw")[0]));
    expect(tags(container).has("TABLE")).toBe(true);
  });
});

test("Show raw works on the owner's message and on an imported record's", async () => {
  const User = renderer("msg.user");
  const imported = event("import.message", { i: 0, role: "assistant", text: "# Heading\n\n<i>x</i>" }, 3);
  for (const [element, text] of [[<User event={user} events={[user]} />, "Hi <img src=x onerror=alert(1)> **there**"], [<ImportedMessage event={imported} events={[imported]} store={null as any} />, "# Heading\n\n<i>x</i>"]] as const) {
    await render(element, async (container) => {
      await act(async () => click(buttons(container, "Show raw")[0]));
      const pre = allNodes(container).find((node) => node.attributes?.class === "raw-text");
      expect(pre.textContent).toBe(text);
      for (const tag of ["IMG", "I", "H1"]) expect(tags(container).has(tag)).toBe(false);
    });
  }
});
