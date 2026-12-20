// The approval card for a connector's tool: its arguments as text, the first
// 4,000 characters, and "Show all" for the call's whole input.
import { expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { check } from "../../src/permissions/rules.ts";
import { App } from "../../src/web/app.tsx";
import { EMPTY_LAYOUT, openThread } from "../../src/web/packages/panes/layout.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at: `${String(cursor).padStart(13, "0")}-000000`, epoch: 0, data, cursor };
}
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

// An ask for `tool` with `input`; the server's summary is those arguments as indented JSON.
function asking(store: Store, tool: string, input: unknown, summary = JSON.stringify(input, null, 2)) {
  const call = { type: "tool_use", id: "call-1", name: tool, input };
  const events = [
    event("thread.created", { title: "T", model: "m", effort: "medium", system: "s" }),
    event("msg.user", { text: "go", clientId: "c1" }),
    event("execution.started", { executionId: "x" }),
    event("msg.assistant", { executionId: "x", model: "m", content: [call], stopReason: "tool_use", usage }),
    event("tool.started", { executionId: "x", callId: call.id, name: tool, input, title: "Notion · notion-create-pages", kind: "other" }),
    event("perm.asked", { executionId: "x", callId: call.id, askId: "ask-1", tool, reason: "Nothing allows it yet.", summary, asks: [summary] }),
  ];
  for (const each of events) store.apply({ type: "event", event: each });
}

function withLayout(check: () => Promise<void>) {
  const layout = JSON.stringify(openThread(EMPTY_LAYOUT, "t1"));
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => layout, setItem() {} };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  return check().finally(() => {
    for (const name of ["matchMedia", "localStorage", "location"]) delete (globalThis as any)[name];
    globalThis.fetch = realFetch;
  });
}

const walk = (node: any, match: (node: any) => boolean, found: any[] = []) => {
  if (node.nodeType === 1 && match(node)) found.push(node);
  node.childNodes?.forEach((child: any) => walk(child, match, found));
  return found;
};
const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

test("a connector call's card shows its arguments as indented text", () =>
  withLayout(async () => {
    const store = createStore();
    asking(store, "notion__notion-search", { query: "roadmap" });
    const html = renderToStaticMarkup(<App store={store} />);
    expect(html).toContain("notion__notion-search");
    expect(html).toContain("&quot;query&quot;: &quot;roadmap&quot;");
    expect(html).not.toContain("Show all");
  }));

test("long arguments show 4,000 characters, and Show all shows the call's whole input", () =>
  withLayout(async () => {
    const store = createStore();
    const input = { content: "a".repeat(5000) + "THE-END" };
    asking(store, "notion__notion-create-pages", input);
    const dom = installDom();
    try {
      const { createRoot } = await import("react-dom/client");
      const root = createRoot(dom.container);
      await act(async () => root.render(<App store={store} />));
      const pre = () => walk(dom.container, (node) => node.tagName === "pre")[0].textContent as string;
      expect(pre().length).toBe(4000);
      expect(pre()).not.toContain("THE-END");
      const showAll = walk(dom.container, (node) => node.tagName === "button" && node.textContent === "Show all")[0];
      await act(async () => propsOf(showAll).onClick({}));
      expect(pre()).toBe(JSON.stringify(input, null, 2));
      expect(pre()).toContain("THE-END");
      expect(walk(dom.container, (node) => node.tagName === "button" && node.textContent === "Show all").length).toBe(0);
      await act(async () => root.unmount());
    } finally {
      dom.uninstall();
    }
  }));

// The server's summary is indented only while the input is shallow, because
// each level indents every line inside it. Show all must not indent it again.
test("Show all prints the server's summary whole, so deep input is not indented again", () =>
  withLayout(async () => {
    const tool = "notion__notion-create-pages";
    let content: unknown = "THE-END";
    for (let level = 0; level < 1000; level++) content = { a: content };
    const input = { content };
    const { summary } = check([], [], tool, input, "/tmp");
    expect(summary.length).toBeGreaterThan(4000);
    const store = createStore();
    asking(store, tool, input, summary);
    const dom = installDom();
    try {
      const { createRoot } = await import("react-dom/client");
      const root = createRoot(dom.container);
      await act(async () => root.render(<App store={store} />));
      const showAll = walk(dom.container, (node) => node.tagName === "button" && node.textContent === "Show all")[0];
      await act(async () => propsOf(showAll).onClick({}));
      expect(walk(dom.container, (node) => node.tagName === "pre")[0].textContent).toBe(summary);
      await act(async () => root.unmount());
    } finally {
      dom.uninstall();
    }
  }));

test("the cut never splits a surrogate pair", () =>
  withLayout(async () => {
    const store = createStore();
    // A pair straddles character 4,000: its first half is the 4,000th character.
    asking(store, "notion__notion-create-pages", { content: "x" }, "a".repeat(3999) + "😀" + "b".repeat(100));
    const html = renderToStaticMarkup(<App store={store} />);
    expect(html).toContain("a".repeat(3999) + "</pre>");
    expect(html).toContain("Show all");
  }));

test("desk's own tools show their summary whole, with no Show all", () =>
  withLayout(async () => {
    const store = createStore();
    const command = "echo " + "z".repeat(5000);
    asking(store, "run_command", { command }, command);
    const html = renderToStaticMarkup(<App store={store} />);
    expect(html).toContain("z".repeat(5000));
    expect(html).not.toContain("Show all");
  }));
