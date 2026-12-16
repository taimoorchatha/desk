// The model list the UI holds, and the last model and effort, which new threads start with.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { lastChoice, refreshModels, rememberChoice } from "../../src/web/models.ts";
import { tryConnect } from "../../src/web/packages/connect.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
let saved: Map<string, string>;
let posted: { path: string; body: any }[];

beforeEach(() => {
  saved = new Map();
  posted = [];
  const browser = {
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    history: { replaceState() {} },
  };
  Object.assign(globalThis, browser);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ["localStorage", "matchMedia", "history"]) delete (globalThis as any)[name];
});

// Answers each path from `answers`, and records what was posted.
function serve(answers: Record<string, unknown>) {
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(answers[path] ?? {});
  }) as any;
}

test("the last choice keeps what it was given and ignores what isn't a model or effort", () => {
  rememberChoice({ model: "claude-opus-5-5" });
  rememberChoice({ effort: "high" });
  expect(lastChoice()).toEqual({ model: "claude-opus-5-5", effort: "high" });

  saved.set("desk.choice", JSON.stringify({ model: 7, effort: "extreme" }));
  expect(lastChoice()).toEqual({});
  saved.set("desk.choice", "not json");
  expect(lastChoice()).toEqual({});
});

test("connecting fetches the model list again, and forgets a last model that is gone", async () => {
  rememberChoice({ model: "fake", effort: "low" });
  const fetched: string[] = [];
  const models = [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low"] }];
  globalThis.fetch = (async (path: string) => {
    fetched.push(path);
    if (path === "/api/models") return Response.json(models);
    return Response.json({ llm: "anthropic", provider: "anthropic", keySource: "ant-profile" });
  }) as any;

  expect(await tryConnect("/api/credentials/check", {})).toBeNull();

  expect(fetched).toEqual(["/api/credentials/check", "/api/models"]);
  expect(lastChoice()).toEqual({ effort: "low" });
});

test("a model list that can't be fetched leaves the last choice alone", async () => {
  rememberChoice({ model: "claude-opus-5-5" });
  globalThis.fetch = (async () => new Response("down", { status: 500 })) as any;
  await refreshModels();
  expect(lastChoice()).toEqual({ model: "claude-opus-5-5" });
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
}

// Opens the "New thread" form with no thread open, and starts it.
async function startThread(answers: Record<string, unknown>) {
  serve({ "/api/status": { llm: "anthropic", defaultWorkspace: "/w" }, "/api/threads": { id: "t9" }, ...answers });
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={createStore()} />));
    const newButton = find(dom.container, (node) => node.tagName === "button" && node.textContent === "New thread");
    await act(async () => reactProps(newButton).onClick());
    const form = find(dom.container, (node) => node.tagName === "form");
    await act(async () => reactProps(form).onSubmit({ preventDefault() {} }));
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

test("a new thread starts with the last model and effort used", async () => {
  const models = [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", contextWindow: 1, efforts: ["high", "xhigh"] }];
  serve({ "/api/models": models });
  await refreshModels();
  rememberChoice({ model: "claude-sonnet-5-5", effort: "xhigh" });
  await startThread({ "/api/models": models });
  expect(posted).toEqual([{ path: "/api/threads", body: { workspace: "/w", model: "claude-sonnet-5-5", effort: "xhigh" } }]);
});

// Other test files may already have loaded a list, but none holds this model.
test("a remembered model the account no longer has is left to the server's default", async () => {
  saved.set("desk.choice", JSON.stringify({ model: "claude-gone-4", effort: "max" }));
  await startThread({ "/api/models": [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["high"] }] });
  expect(posted).toEqual([{ path: "/api/threads", body: { workspace: "/w" } }]);
});

test("a remembered effort the remembered model doesn't take is left to the server's default", async () => {
  const models = [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 1, efforts: ["low", "high", "max"] }];
  serve({ "/api/models": models });
  await refreshModels();
  rememberChoice({ model: "claude-sonnet-4-6", effort: "xhigh" });
  await startThread({ "/api/models": models });
  expect(posted).toEqual([{ path: "/api/threads", body: { workspace: "/w", model: "claude-sonnet-4-6" } }]);
});
