// The connect screen and the fake-model banner appear only when nothing works:
// a model from OpenAI or a local server is a working model too.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const fake = { id: "fake", name: "fake (canned)", contextWindow: 1, efforts: [] };
const local = { id: "llama3", name: "llama3", contextWindow: 32_000, efforts: [], provider: "ollama" };

beforeEach(() => {
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).history = { replaceState() {} };
});
afterEach(async () => {
  await emptyModelLists();
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
  delete (globalThis as any).matchMedia;
  delete (globalThis as any).history;
});

// desk started with no Claude credentials, and a model list that answers as given.
async function startWith(models: object[]): Promise<{ hash: string; text: string }> {
  globalThis.fetch = (async (path: string) => Response.json(path === "/api/models" ? models : { llm: "fake", defaultWorkspace: "/w" })) as any;
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={createStore()} />));
    const text = dom.container.textContent as string;
    await act(async () => root.unmount());
    return { hash: location.hash, text };
  } finally {
    dom.uninstall();
  }
}

// Claude chats are still answered by the canned model, so the banner stays.
test("with a local provider working, desk opens on its chats and says Claude chats are canned", async () => {
  const started = await startWith([local]);
  expect(started.hash).toBe("");
  expect(started.text).toContain("Claude isn't connected: Claude chats get canned replies.");
  expect(started.text).not.toContain("Fake model");
});

test("with only the fake model listed, desk still opens the connect screen", async () => {
  const started = await startWith([fake]);
  expect(started.hash).toBe("#connect");
  expect(started.text).toContain("Fake model: replies are canned");
});

test("the connect screen points at Model providers for OpenAI and local models", () => {
  (globalThis as any).location = { hash: "#connect" };
  const html = renderToStaticMarkup(<App store={createStore()} />);
  expect(html).toContain('<a href="#settings/providers">Model providers</a>');
});
