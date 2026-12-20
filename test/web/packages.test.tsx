// Every shipped package can be turned off, and one that fails to register is
// left out alone (docs/principles.md: a broken package fails alone).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { definePackage, failedPackages, register, registerPackages, Slot, unregister, type DeskPackage } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const thread = [
  event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" }),
  event("msg.user", { text: "List the files", clientId: "c1" }),
  event("execution.started", { executionId: "x1" }),
  event("msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text: "Looking", citations: null }], stopReason: "tool_use", usage }),
  event("tool.started", { executionId: "x1", callId: "k1", name: "list_files", input: {}, title: "list files", kind: "read" }),
];

const realFetch = globalThis.fetch;
beforeEach(() => {
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  globalThis.fetch = (async () => Response.json({ llm: "fake", version: "1", defaultWorkspace: "/w" })) as any;
});
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
  delete (globalThis as any).matchMedia;
  delete (globalThis as any).history;
});

// Renders in the fake DOM, so effects run and a contribution that throws shows its failure.
async function pageText(): Promise<string> {
  const store = createStore();
  for (const each of thread) store.apply({ type: "event", event: each });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container, { onCaughtError() {} });
    await act(async () => root.render(<App store={store} />));
    const text = dom.container.textContent;
    await act(async () => root.unmount());
    return text;
  } finally {
    dom.uninstall();
  }
}

for (const id of ["threads", "chat-view", "connect", "panes", "chat", "tool-timeline"]) {
  test(`with ${id} turned off, desk still draws a usable page`, async () => {
    const pkg = builtinPackages.find((each) => each.id === id)!;
    unregister(id);
    try {
      const text = await pageText();
      expect(text).not.toContain("failed:");
      // The New thread button, or a chat's composer hint; this thread is replying.
      const hasComposer = text.includes("Enter sends") || text.includes("Enter steers");
      const usable = text.includes("New thread") || hasComposer;
      expect(usable).toBe(true);
    } finally {
      register(pkg);
    }
  });
}

test("a missing package in the list is listed in failedPackages, and the others register", () => {
  const fine = definePackage({ id: "test-after-missing", slots: { panel: { kind: "test-after-missing", render: () => <p>still here</p> } } });
  registerPackages([undefined as unknown as DeskPackage, fine]);
  try {
    expect(failedPackages).toEqual([{ id: "(missing)", error: "A package in the list didn't load. Reload the page." }]);
    expect(renderToStaticMarkup(<Slot name="panel" keyedBy="test-after-missing" />)).toBe("<p>still here</p>");
  } finally {
    unregister("test-after-missing");
    failedPackages.length = 0;
  }
});

test("a package whose register throws is listed in failedPackages, and the others register", () => {
  const broken = definePackage({ id: "test-broken", defines: { "elsewhere.card": { kind: "many" } } });
  const fine = definePackage({ id: "test-fine", slots: { panel: { kind: "test-fine", render: () => <p>fine panel</p> } } });
  registerPackages([broken, fine]);
  try {
    expect(failedPackages).toEqual([{ id: "test-broken", error: "test-broken may only define slots named test-broken.*, not elsewhere.card" }]);
    expect(renderToStaticMarkup(<Slot name="panel" keyedBy="test-fine" />)).toBe("<p>fine panel</p>");
  } finally {
    unregister("test-fine");
    failedPackages.length = 0;
  }
});
