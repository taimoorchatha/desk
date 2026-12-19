// The model and effort pickers in each composer, and the note a model change leaves.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { refreshModels } from "../../src/web/models.ts";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";
import { modelRows, openModels, pickModel } from "./model-picker-kit.ts";

const realFetch = globalThis.fetch;
const all = ["low", "medium", "high", "xhigh", "max"];
const models = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: all },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 1, efforts: ["low", "medium", "high", "max"] },
];
let posted: { path: string; body: unknown }[];
let saved: Map<string, string>;

beforeEach(async () => {
  posted = [];
  saved = new Map();
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(path === "/api/models" ? models : { ok: true });
  }) as any;
  await refreshModels();
});

afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
  delete (globalThis as any).localStorage;
});

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  return store;
}

const created = (model: string, effort: string) => event("thread.created", { title: "T", model, effort, system: "s" });
const render = (events: StoredEvent[]) => renderToStaticMarkup(<App store={storeWith(events)} />);

test("the pickers show the thread's model and effort, and that model's levels", () => {
  const html = render([created("claude-sonnet-4-6", "medium")]);
  expect(html).toContain('aria-label="Model: Claude Sonnet 4.6"');
  expect(html).toContain('<option value="medium" selected="">medium</option>');
  expect(html).not.toContain(">xhigh</option>");
});

test("a model the list doesn't hold still shows as the thread's", () => {
  expect(render([created("fake", "low")])).toContain('aria-label="Model: fake"');
});

test("both pickers are disabled while a reply runs", () => {
  const html = render([created("claude-opus-5-5", "medium"), event("execution.started", { executionId: "x1" })]);
  expect(html).toMatch(/<button [^>]*disabled=""[^>]*aria-label="Model: Claude Opus 5.5"/);
  expect(html).toContain('<select aria-label="Effort" disabled="">');
});

test("a model change leaves one note in the timeline, naming the model", () => {
  const html = render([created("claude-opus-5-5", "medium"), event("thread.model_changed", { model: "claude-sonnet-4-6" })]);
  const note = "Switched to Claude Sonnet 4.6. This reply re-reads the whole thread without the cache.";
  expect(html.split(note).length - 1).toBe(1);
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function picker(root: any, label: string): any {
  if (root.attributes?.["aria-label"] === label) return reactProps(root);
  for (const child of root.childNodes ?? []) {
    const found = picker(child, label);
    if (found) return found;
  }
}

async function choose(events: StoredEvent[], label: string, value: string, look?: (container: any) => Promise<void>) {
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={storeWith(events)} />));
    if (look) await look(dom.container);
    else if (label === "Model") await pickModel(dom.container, value);
    else await act(async () => picker(dom.container, label).onChange({ target: { value } }));
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
    delete (globalThis as any).matchMedia;
  }
}

// New threads follow Settings, so a picker no longer saves a choice for them.
test("choosing an effort posts it for that thread only", async () => {
  await choose([created("claude-opus-5-5", "medium")], "Effort", "xhigh");
  expect(posted).toEqual([{ path: "/api/threads/t1/settings", body: { effort: "xhigh" } }]);
  expect(saved.has("desk.choice")).toBe(false);
});

test("a model that doesn't take the thread's effort starts at high", async () => {
  await choose([created("claude-opus-5-5", "xhigh")], "Model", "Claude Sonnet 4.6");
  expect(posted).toContainEqual({ path: "/api/threads/t1/settings", body: { model: "claude-sonnet-4-6", effort: "high" } });
  expect(saved.has("desk.choice")).toBe(false);
});

test("the open picker lists the models, and a pick is remembered for Recent", async () => {
  await choose([created("claude-opus-5-5", "high")], "Model", "", async (container) => {
    await openModels(container);
    expect(modelRows(container)).toEqual([["Claude Opus 5.5", false], ["Claude Sonnet 4.6", false]]);
  });
  await choose([created("claude-opus-5-5", "high")], "Model", "Claude Sonnet 4.6");
  expect(saved.get("desk.recentModels")).toBe('["claude-sonnet-4-6"]');
});
