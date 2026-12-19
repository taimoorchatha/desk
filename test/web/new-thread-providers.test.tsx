// New threads on another provider: the New thread panel names the provider of
// the model it starts, and Settings' default model saves defaults.provider.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { refreshModels, refreshProviders } from "../../src/web/models.ts";
import { NewThreadDefaults } from "../../src/web/packages/settings/defaults.tsx";
import { NewThread } from "../../src/web/packages/threads/new-thread.tsx";
import { installDom } from "./dom.ts";
import { emptyModelLists } from "./models-kit.ts";

const models = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low", "high"] },
  { id: "gpt-oss", name: "gpt-oss", contextWindow: 128_000, efforts: ["low", "high"], provider: "ollama", tools: "native" },
  { id: "tiny", name: "tiny", contextWindow: 8_000, efforts: [], provider: "ollama", tools: "prompted", note: "Ollama loads 4k of context unless told otherwise." },
];
const realFetch = globalThis.fetch;
let posted: { method: string; path: string; body: any }[];
let savedDefaults: object;
let dom: ReturnType<typeof installDom>;
let root: any;

beforeEach(async () => {
  posted = [];
  savedDefaults = { model: "gpt-oss", provider: "ollama", workspace: "/w", title: "T", system: "s", effort: "high", efforts: {} };
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ method: init.method ?? "GET", path, body: JSON.parse(String(init.body)) });
    if (path === "/api/models") return Response.json(models);
    if (path === "/api/providers") return Response.json({ presets: [], endpoints: [{ id: "ollama", name: "Ollama" }] });
    if (path === "/api/settings") return Response.json({ effective: { defaults: savedDefaults }, file: { defaults: savedDefaults }, problem: null, versions: [], tools: [] });
    return Response.json({ id: "t9" });
  }) as any;
  await refreshModels();
  await refreshProviders();
  dom = installDom();
});

afterEach(async () => {
  await act(async () => root.unmount());
  await emptyModelLists();
  dom.uninstall();
  globalThis.fetch = realFetch;
  for (const name of ["localStorage", "location"]) delete (globalThis as any)[name];
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(match: (node: any) => boolean, at: any = dom.container): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}
const button = (text: string) => find((node) => node.tagName === "button" && node.textContent === text);
const field = (label: string) => find((node) => node.tagName === "select", find((node) => node.tagName === "label" && node.textContent.startsWith(label)));
const choose = (node: any, value: string) => act(async () => reactProps(node).onChange({ target: { value } }));

async function mount(element: any) {
  Object.assign(Object.getPrototypeOf(dom.container), { getBoundingClientRect: () => ({ bottom: 0 }), contains: () => true });
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(element));
}

test("the panel starts on the default model's provider, and posts that provider with the bare model id", async () => {
  await mount(<NewThread defaultWorkspace="/w" />);
  await act(async () => reactProps(find((node) => node.attributes?.["aria-label"] === "New thread options" && node.tagName === "button")).onClick());
  expect(reactProps(field("Model")).value).toBe("ollama/gpt-oss");
  await act(async () => reactProps(button("Start")).onClick());
  expect(posted[0]!.body).toEqual({ workspace: "/w", model: "gpt-oss", provider: "ollama", effort: "high" });
});

test("a Claude model in the panel names no provider, and a model's note shows under the picker", async () => {
  await mount(<NewThread defaultWorkspace="/w" />);
  await act(async () => reactProps(find((node) => node.attributes?.["aria-label"] === "New thread options" && node.tagName === "button")).onClick());
  await choose(field("Model"), "ollama/tiny");
  expect(dom.container.textContent).toContain("Ollama loads 4k of context unless told otherwise.");
  await choose(field("Model"), "claude-opus-5-5");
  expect(dom.container.textContent).not.toContain("Ollama loads 4k");
  await act(async () => reactProps(button("Start")).onClick());
  expect(posted[0]!.body).toEqual({ workspace: "/w", model: "claude-opus-5-5", effort: "high" });
});

test("Settings saves the default model with its provider, and Claude's without one", async () => {
  await mount(<NewThreadDefaults />);
  expect(reactProps(field("Model")).value).toBe("ollama/gpt-oss");
  await choose(field("Model"), "ollama/tiny");
  await act(async () => reactProps(button("Save")).onClick());
  expect(posted.at(-1)!.body.settings.defaults).toMatchObject({ model: "tiny", provider: "ollama" });
  await choose(field("Model"), "claude-opus-5-5");
  await act(async () => reactProps(button("Save")).onClick());
  const saved = posted.at(-1)!.body.settings.defaults;
  expect(saved.model).toBe("claude-opus-5-5");
  expect("provider" in saved).toBe(false);
});
