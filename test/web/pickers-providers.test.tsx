// The model picker with more than one provider: models grouped under their
// provider's name with badges, a chat's other providers greyed out, and no
// effort picker for a model that takes no levels.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { modelBadges, refreshModels, refreshProviders } from "../../src/web/models.ts";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";
import { modelButton, modelRows, openModels, pickModel } from "./model-picker-kit.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const claude = { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low", "high"] };
const gpt = { id: "gpt-6-sol", name: "GPT-6.2 Sol", contextWindow: 400_000, efforts: ["low", "high"], provider: "openai", tools: "native", vision: true, thinking: true };
const llama = { id: "llama3", name: "llama3", contextWindow: 32_000, efforts: [], provider: "ollama", tools: "prompted", note: "Ollama loads 4k of context unless told otherwise." };
const endpoints = [{ id: "openai", name: "OpenAI" }, { id: "ollama", name: "Ollama" }];
let posted: { path: string; body: unknown }[];

beforeEach(async () => {
  posted = [];
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path === "/api/models") return Response.json([claude, gpt, llama]);
    if (path === "/api/providers") return Response.json({ presets: [], endpoints });
    return Response.json({ ok: true });
  }) as any;
  await refreshModels();
  await refreshProviders();
});

afterEach(async () => {
  await emptyModelLists();
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
  delete (globalThis as any).localStorage;
});

let cursor = 0;
function created(model: string, provider?: string): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  const data = { title: "T", model, effort: "high", system: "s", ...(provider ? { provider } : {}) };
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type: "thread.created", v: 1, at, epoch: 0, data, cursor };
}

function render(event: StoredEvent): string {
  const store = createStore();
  store.apply({ type: "event", event });
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  return renderToStaticMarkup(<App store={store} />);
}

// Opens the chat's model picker on the fake DOM and hands it to look.
async function inChat(event: StoredEvent, look: (container: any) => Promise<void>) {
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const store = createStore();
    store.apply({ type: "event", event });
    (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
    await act(async () => root.render(<App store={store} />));
    await look(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
    delete (globalThis as any).matchMedia;
  }
}

test("in an OpenAI chat its models come first and can be picked, and the others are greyed out with why", async () => {
  await inChat(created("gpt-6-sol", "openai"), async (container) => {
    expect(modelButton(container).textContent).toBe("GPT-6.2 SolOpenAI");
    await openModels(container);
    expect(modelRows(container)).toEqual([["GPT-6.2 Sol", false], ["Claude Opus 5.5", true], ["llama3", true]]);
    expect(container.textContent).toContain("Start a new chat to use AnthropicClaude Opus 5.5");
    expect(container.textContent).toContain("Start a new chat to use Ollamallama3weak at tools · 32k");
  });
});

test("in a Claude chat the other providers' models are greyed out the same way", async () => {
  await inChat(created("claude-opus-5-5"), async (container) => {
    await openModels(container);
    expect(modelRows(container)).toEqual([["Claude Opus 5.5", false], ["GPT-6.2 Sol", true], ["llama3", true]]);
    expect(container.textContent).toContain("Start a new chat to use OpenAI");
  });
});

test("a model that takes no effort levels hides the effort picker and shows its note", () => {
  const html = render(created("llama3", "ollama"));
  expect(html).not.toContain('aria-label="Effort"');
  expect(html).toContain("Ollama loads 4k of context unless told otherwise.");
  expect(render(created("gpt-6-sol", "openai"))).toContain('aria-label="Effort"');
});

test("badges say what a model can do, and Claude's get none", () => {
  expect(modelBadges({ ...llama, tools: "none" } as any)).toEqual(["no tools", "32k context"]);
  expect(modelBadges({ ...llama, tools: "unknown", contextWindow: 1_000_000 } as any)).toEqual(["tools unknown", "1M context"]);
  expect(modelBadges(claude as any)).toEqual([]);
});

test("picking a model posts its bare id, never the provider-prefixed value", async () => {
  const other = { ...gpt, id: "gpt-6-luna", name: "GPT-6 Luna" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(path === "/api/models" ? [claude, gpt, other] : path === "/api/providers" ? { presets: [], endpoints } : { ok: true });
  }) as any;
  await refreshModels();
  await inChat(created("gpt-6-sol", "openai"), (container) => pickModel(container, "GPT-6 Luna"));
  expect(posted).toEqual([{ path: "/api/threads/t1/settings", body: { model: "gpt-6-luna" } }]);
});
