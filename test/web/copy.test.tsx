import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act, type ReactElement } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { CopyButton, Markdown } from "../../src/web/markdown.tsx";
import { chat } from "../../src/web/packages/chat.tsx";
import { toolTimeline } from "../../src/web/packages/tools.tsx";
import { installDom } from "./dom.ts";

let copied: string[] = [];
beforeEach(() => {
  copied = [];
  const clipboard = { writeText: async (text: string) => void copied.push(text) };
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
});
afterEach(() => {
  delete (navigator as any).clipboard;
});

// Every button whose text is the given text. Only buttons: a message's hover
// actions row holds just its Copy button, so the row's text is "Copy" too.
function findAll(node: any, text: string): any[] {
  const own = node.nodeName === "BUTTON" && node.textContent === text ? [node] : [];
  return [...own, ...(node.childNodes ?? []).flatMap((child: any) => findAll(child, text))];
}

// Calls the click handler React attached to a fake DOM button.
function click(button: any) {
  return button[Object.keys(button).find((key) => key.startsWith("__reactProps"))!].onClick();
}

// Renders the element, clicks every button with the label in order, and
// returns the container's text after the clicks.
async function clickEveryCopy(element: ReactElement, label = "Copy"): Promise<string> {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(element));
    for (const button of findAll(dom.container, label)) await act(async () => click(button));
    const text = dom.container.textContent;
    await act(async () => root.unmount());
    return text;
  } finally {
    dom.uninstall();
  }
}

function event(type: string, data: unknown, cursor: number): StoredEvent {
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at: "0", epoch: 0, data, cursor };
}

test("a code block shows its language and copies its code", async () => {
  const text = await clickEveryCopy(<Markdown text={"Run:\n\n```sh\nls -la & echo '<b>'\n```"} />);
  expect(copied).toEqual(["ls -la & echo '<b>'"]);
  expect(text).toContain("sh");
  expect(text).toContain("Copied");
});

test("a reply's Copy as Markdown writes its raw Markdown", async () => {
  const Reply = (chat.slots!["message.renderer"] as any[]).find((entry) => entry.type === "msg.assistant").render;
  const content = [{ type: "text", text: "# Title\n\n**bold**", citations: null }];
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content, stopReason: "end_turn", usage }, 1);
  await clickEveryCopy(<Reply event={reply} events={[reply]} />, "Copy as Markdown");
  expect(copied).toEqual(["# Title\n\n**bold**"]);
});

test("command output's Copy writes stdout then stderr", async () => {
  const Timeline = (toolTimeline.slots!["message.renderer"] as any).render;
  const started = event("tool.started", { executionId: "x1", callId: "a", name: "bash", input: {}, title: "ls", kind: "execute" }, 1);
  const display = { type: "command", command: "ls", stdout: "a.md\n", stderr: "ls: b: missing", exitCode: 1 };
  const ended = event("tool.ended", { executionId: "x1", callId: "a", status: "error", output: "x", ms: 1, display }, 2);
  await clickEveryCopy(<Timeline event={started} events={[started, ended]} />);
  expect(copied).toEqual(["a.md\n\nls: b: missing"]);
});

// The 1.5 s timers this test's own button sets that are still pending. Counting
// jest.getTimerCount() instead would include timers left behind by other test
// files that share the process, so the answer would depend on file order.
function watchCopyTimers() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const pending = new Set<unknown>();
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== 1500) return realSet(callback, ms, ...args);
    const id: unknown = realSet(() => {
      pending.delete(id);
      callback();
    }, ms, ...args);
    pending.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: any) => {
    pending.delete(id);
    return realClear(id);
  }) as typeof clearTimeout;
  return {
    pending: () => pending.size,
    restore() {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    },
  };
}

test("Copied turns back to Copy after 1.5 s, and an unmounted button leaves no timer", async () => {
  jest.useFakeTimers();
  const timers = watchCopyTimers();
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<CopyButton text="x" />));
    const button = dom.container.childNodes[0];
    await act(async () => click(button));
    expect(dom.container.textContent).toBe("Copied");
    expect(timers.pending()).toBe(1);
    await act(async () => jest.advanceTimersByTime(1500));
    expect(dom.container.textContent).toBe("Copy");
    expect(timers.pending()).toBe(0);
    await act(async () => click(button));
    expect(timers.pending()).toBe(1);
    await act(async () => root.unmount());
    expect(timers.pending()).toBe(0);
  } finally {
    dom.uninstall();
    timers.restore();
    jest.useRealTimers();
  }
});
