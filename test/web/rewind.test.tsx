// The rewind flow as a browser shows it: a checkpoint's action, the confirm
// step with the changed files, and a composer that waits while files restore.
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

// A finished reply whose one step wrote a file, with the checkpoint taken before it.
function wroteFile(): { store: Store; checkpoint: StoredEvent } {
  const call = { type: "tool_use", id: "call1", name: "write_file", input: { path: "notes2.txt", content: "hi" } };
  const events = [
    event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" }),
    event("msg.user", { text: "write notes2.txt", clientId: "c1" }),
    event("execution.started", { executionId: "x1" }),
    event("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage }),
    event("tool.started", { executionId: "x1", callId: "call1", name: "write_file", input: call.input, title: "write notes2.txt", kind: "edit" }),
    event("checkpoint.created", { executionId: "x1", step: 1, commit: "abc" }),
    event("tool.ended", { executionId: "x1", callId: "call1", status: "completed", output: "wrote", ms: 1 }),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
  ];
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return { store, checkpoint: events[5]! };
}

// The rewind's answer waits until the test lets it go.
let letRewindFinish = () => {};
const requests: { url: string; body?: unknown }[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  requests.length = 0;
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push(init?.body ? { url, body: JSON.parse(String(init.body)) } : { url });
    if (url.endsWith("/changes")) return Response.json({ files: ["notes2.txt", "README.md"] });
    if (url.endsWith("/rewind")) await new Promise<void>((resolve) => (letRewindFinish = resolve));
    return Response.json({ files: ["notes2.txt", "README.md"] }, { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

// The props React gave the first element `match` picks.
function propsOf(root: any, match: (node: any) => boolean): any {
  let found: any;
  const walk = (node: any) => {
    if (!found && match(node)) found = node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

const button = (text: string) => (node: any) => node.tagName === "button" && node.textContent === text;
const textarea = (node: any) => node.tagName === "textarea";

test("a step that changed files offers to rewind them", () => {
  const html = renderToStaticMarkup(<App store={wroteFile().store} />);
  expect(html).toContain("Rewind files to before this step");
});

test("rewinding lists the changed files, then posts the checkpoint, and the composer waits until it's done", async () => {
  const { store, checkpoint } = wroteFile();
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await act(async () => propsOf(dom.container, button("Rewind files to before this step")).onClick());
    expect(dom.container.textContent).toContain("notes2.txt");
    expect(dom.container.textContent).toContain("README.md");
    expect(dom.container.textContent).toContain("A rewind never touches nested git repos");
    expect(requests).toContainEqual({ url: `/api/threads/t1/checkpoints/${checkpoint.id}/changes` });

    let rewinding: Promise<void> = Promise.resolve();
    await act(async () => {
      rewinding = propsOf(dom.container, button("Rewind")).onClick();
    });
    const confirmed = ["notes2.txt", "README.md"];
    expect(requests).toContainEqual({ url: "/api/threads/t1/rewind", body: { checkpointEventId: checkpoint.id, files: confirmed } });
    expect(propsOf(dom.container, textarea).disabled).toBe(true);
    expect(dom.container.textContent).toContain("Rewinding files…");

    await act(async () => {
      letRewindFinish();
      await rewinding;
    });
    expect(propsOf(dom.container, textarea).disabled).toBe(false);
    expect(dom.container.textContent).not.toContain("Rewinding files…");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

// Another reply can change files while the confirm is open; the server then
// refuses, and the confirm shows the new list rather than restoring it unseen.
test("when the files changed since the confirm opened, it shows the new list and restores nothing", async () => {
  const { store } = wroteFile();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push(init?.body ? { url, body: JSON.parse(String(init.body)) } : { url });
    if (url.endsWith("/changes")) return Response.json({ files: ["notes2.txt"] });
    if (url.endsWith("/rewind")) return Response.json({ files: ["README.md", "notes2.txt"] }, { status: 412 });
    return new Response("", { status: 500 });
  }) as typeof fetch;
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await act(async () => propsOf(dom.container, button("Rewind files to before this step")).onClick());
    expect(dom.container.textContent).not.toContain("README.md");
    await act(async () => propsOf(dom.container, button("Rewind")).onClick());
    expect(dom.container.textContent).toContain("README.md");
    expect(dom.container.textContent).toContain("Files changed since this list was shown");
    expect(propsOf(dom.container, button("Rewind"))).toBeDefined();
    expect(propsOf(dom.container, textarea).disabled).toBe(false);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a rewind shows how many files it restored, and which", () => {
  const { store, checkpoint } = wroteFile();
  const restored = { checkpointEventId: checkpoint.id, files: ["notes2.txt", "README.md"], commitBefore: "def" };
  store.apply({ type: "event", event: event("checkpoint.restored", restored) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Files rewound; 2 files were restored: notes2.txt, README.md.");
});

// UAT run TE (G225): the rewind that starts a branch changes files in the
// parent, which showed no sign of why.
test("a rewind made to start a branch names the branch", () => {
  const { store, checkpoint } = wroteFile();
  const created = { title: "New thread", model: "m", effort: "medium", system: "s", branch: { chat: "t1", from: "t1", after: "e4", through: "e4", how: "after" } };
  store.apply({ type: "event", event: { ...event("thread.created", created), thread: "t2" } });
  store.apply({ type: "event", event: { ...event("msg.user", { text: "Try fish", clientId: "c2" }), thread: "t2" } });
  const restored = { checkpointEventId: checkpoint.id, files: ["notes2.txt"], commitBefore: "def", forBranch: "t2" };
  store.apply({ type: "event", event: event("checkpoint.restored", restored) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Files rewound for branch &quot;Try fish&quot;; 1 file was restored: notes2.txt.");
});

test("a rewind that stopped part-way names the files it left", () => {
  const { store, checkpoint } = wroteFile();
  const restored = { checkpointEventId: checkpoint.id, files: ["a.txt"], commitBefore: "def", leftInPlace: ["sub/f.txt"] };
  store.apply({ type: "event", event: event("checkpoint.restored", restored) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("1 file was restored: a.txt. The rewind stopped part-way; sub/f.txt may still differ from the checkpoint.");
});
