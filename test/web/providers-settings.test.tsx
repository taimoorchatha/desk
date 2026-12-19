// Settings, "Model providers": each provider's state, a key field that is never
// filled back in, Check, Forget key and Refresh.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { refreshModels, refreshProviders } from "../../src/web/models.ts";
import { ProvidersSection } from "../../src/web/packages/settings/providers.tsx";
import { installDom } from "./dom.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
afterEach(async () => {
  await emptyModelLists();
  globalThis.fetch = realFetch;
});

const presets = [
  { kind: "openai", name: "OpenAI", address: "https://api.openai.com/v1", key: "required", untested: true },
  { kind: "ollama", name: "Ollama", address: "http://127.0.0.1:11434/v1", key: "none", untested: true },
];
const openai = { id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", hasKey: false, keySource: null, reachable: null, error: null, warning: null };
const ollama = { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1", hasKey: false, keySource: null, reachable: true, error: null, warning: null };

// Answers the section's routes from `endpoints`, which a test can change, and records every call.
function fakeServer(endpoints: object[], models: object[] = [], found: object[] = [], extra: Record<string, object> = {}) {
  const state = { endpoints, models };
  const calls: { method: string; url: string; body?: any }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/models") return Response.json(state.models);
    if (url === "/api/providers") return Response.json({ presets, endpoints: state.endpoints });
    if (url === "/api/providers/local") return Response.json({ found });
    if (url in extra && !init?.method) return Response.json(extra[url]);
    return Response.json({ ok: true });
  }) as typeof fetch;
  return { state, calls };
}

async function render() {
  await refreshModels();
  await refreshProviders();
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<ProvidersSection />));
  const find = (matches: (node: any) => boolean) => {
    const found: any[] = [];
    const walk = (node: any) => {
      if (node.nodeType === 1 && matches(node)) found.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  const button = (label: string) => find((node) => node.tagName === "button" && props(node).children === label)[0];
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, find, props, button, done };
}

test("each provider shows its state: no key, working with its models, or the check's error", async () => {
  const models = [{ id: "llama", name: "llama", contextWindow: 1, efforts: [], provider: "ollama" }];
  fakeServer([openai, { ...ollama, error: null }], models);
  const ui = await render();
  expect(ui.text()).toContain("No key for this address");
  expect(ui.text()).toContain("Working: 1 model");
  await ui.done();

  fakeServer([{ ...openai, hasKey: true, keySource: "file", reachable: true, error: "The key for OpenAI was refused: bad key" }]);
  const refused = await render();
  expect(refused.text()).toContain("The key for OpenAI was refused: bad key");
  expect(refused.text()).toContain("Key saved in credentials.json");
  await refused.done();
});

test("a key is posted for that provider, then cleared from the field and never shown again", async () => {
  const server = fakeServer([openai]);
  const ui = await render();
  const [field] = ui.find((node) => node.tagName === "input");
  expect(ui.props(field).type).toBe("password");
  await act(async () => ui.props(field).onChange({ target: { value: "sk-secret" } }));
  server.state.endpoints = [{ ...openai, hasKey: true, keySource: "file", reachable: true }];
  const form = ui.find((node) => node.tagName === "form")[0];
  await act(async () => ui.props(form).onSubmit({ preventDefault() {} }));
  expect(ui.props(field).value).toBe("");
  expect(ui.text()).not.toContain("sk-secret");
  expect(ui.text()).toContain("Key saved in credentials.json");
  await ui.done();
  expect(server.calls.filter((call) => call.method === "POST" && call.url !== "/api/providers/local").map((call) => [call.url, call.body])).toEqual([
    ["/api/credentials", { provider: "openai", apiKey: "sk-secret" }],
    ["/api/providers/refresh", {}],
  ]);
});

test("a refused key shows the server's reason", async () => {
  globalThis.fetch = (async (url: string) => (url === "/api/credentials" ? Response.json({ error: "The key for OpenAI was refused" }, { status: 400 }) : Response.json({ presets, endpoints: [openai] }))) as typeof fetch;
  const ui = await render();
  const [field] = ui.find((node) => node.tagName === "input");
  await act(async () => ui.props(field).onChange({ target: { value: "wrong" } }));
  await act(async () => ui.props(ui.find((node) => node.tagName === "form")[0]).onSubmit({ preventDefault() {} }));
  expect(ui.text()).toContain("The key for OpenAI was refused");
  await ui.done();
});

test("Check asks for that provider, Forget key only appears for a saved key, and a provider with no key has no field", async () => {
  const server = fakeServer([{ ...openai, hasKey: true, keySource: "env" }, ollama]);
  const ui = await render();
  const keyFields = ui.find((node) => node.tagName === "input" && ui.props(node).type === "password");
  expect(keyFields).toHaveLength(1);
  expect(ui.button("Forget key")).toBeUndefined();
  await act(async () => ui.props(ui.button("Check")).onClick());
  await ui.done();
  expect(server.calls.find((call) => call.url === "/api/credentials/check")?.body).toEqual({ provider: "openai" });

  const saved = fakeServer([{ ...openai, hasKey: true, keySource: "file" }]);
  const withSaved = await render();
  await act(async () => withSaved.props(withSaved.button("Forget key")).onClick());
  await withSaved.done();
  expect(saved.calls.find((call) => call.method === "DELETE")?.url).toBe("/api/credentials?provider=openai");
});

test("Refresh models asks the server to read every list again", async () => {
  const server = fakeServer([ollama]);
  const ui = await render();
  await act(async () => ui.props(ui.button("Refresh models")).onClick());
  await ui.done();
  expect(server.calls.some((call) => call.method === "POST" && call.url === "/api/providers/refresh")).toBe(true);
});

const settingsPuts = (calls: { method: string; url: string; body?: any }[]) => calls.filter((call) => call.method === "PUT").map((call) => [call.url, call.body]);
const basic = (endpoint: any) => ({ id: endpoint.id, name: endpoint.name, kind: endpoint.kind, baseUrl: endpoint.baseUrl });

test("Add saves the chosen kind after the endpoints already held, under the next free id, and marks untested kinds", async () => {
  const server = fakeServer([openai]);
  const ui = await render();
  expect(ui.text()).toContain("OpenAI (untested)");
  expect(ui.text()).toContain("Untested: this kind hasn't passed its own run against a real server yet.");
  const [add] = ui.find((node) => node.tagName === "form").slice(-1);
  await act(async () => ui.props(add).onSubmit({ preventDefault() {} }));
  await ui.done();
  const added = { id: "openai-2", name: "OpenAI 2", kind: "openai", baseUrl: "https://api.openai.com/v1" };
  expect(settingsPuts(server.calls)).toEqual([["/api/settings", { settings: { endpoints: [basic(openai), added] } }]]);
});

test("picking another kind fills its address, and the typed address is what is saved", async () => {
  const server = fakeServer([]);
  const ui = await render();
  const kind = ui.find((node) => node.tagName === "select")[0];
  await act(async () => ui.props(kind).onChange({ target: { value: "ollama" } }));
  const address = ui.find((node) => node.tagName === "input").find((node) => ui.props(node)["aria-label"] === "Address");
  expect(ui.props(address).value).toBe("http://127.0.0.1:11434/v1");
  await act(async () => ui.props(address).onChange({ target: { value: " http://127.0.0.1:9999/v1 " } }));
  await act(async () => ui.props(ui.find((node) => node.tagName === "form")[0]).onSubmit({ preventDefault() {} }));
  await ui.done();
  expect(settingsPuts(server.calls)).toEqual([["/api/settings", { settings: { endpoints: [{ id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:9999/v1" }] } }]]);
});

test("Remove saves the list without that provider and keeps the others", async () => {
  const server = fakeServer([openai, ollama]);
  const ui = await render();
  const removeOpenai = ui.find((node) => node.tagName === "button" && ui.props(node).children === "Remove")[0];
  await act(async () => ui.props(removeOpenai).onClick());
  await ui.done();
  expect(settingsPuts(server.calls)).toEqual([["/api/settings", { settings: { endpoints: [basic(ollama)] } }]]);
});

test("a local server desk found is offered by name and address, and Add it saves it", async () => {
  const server = fakeServer([], [], [{ kind: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" }]);
  const ui = await render();
  expect(ui.text()).toContain("Ollama is running at 127.0.0.1:11434.");
  await act(async () => ui.props(ui.button("Add it")).onClick());
  await ui.done();
  expect(settingsPuts(server.calls)).toEqual([["/api/settings", { settings: { endpoints: [{ id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1" }] } }]]);
});

test("a listed model beats the error an earlier Check left on the server", async () => {
  const models = [{ id: "llama", name: "llama", contextWindow: 1, efforts: [], provider: "ollama" }];
  fakeServer([{ ...ollama, error: "Ollama answered 503." }], models);
  const ui = await render();
  expect(ui.text()).toContain("Working: 1 model");
  expect(ui.text()).not.toContain("Ollama answered 503.");
  await ui.done();
});

test("a settings.json that can't be read is shown, and Add, Add it and Remove stay off", async () => {
  const found = [{ kind: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" }];
  const server = fakeServer([openai], [], found, { "/api/settings": { problem: "Unexpected trailing comma" } });
  const ui = await render();
  expect(ui.text()).toContain("settings.json can't be used");
  expect(ui.text()).toContain("Unexpected trailing comma");
  expect(ui.text()).not.toContain("No other provider added yet.");
  const isDisabled = (node: any) => ui.props(node).disabled;
  const remove = ui.find((node) => node.tagName === "button" && ui.props(node).children === "Remove")[0];
  const addButton = ui.find((node) => node.tagName === "button" && ui.props(node).type === "submit").slice(-1)[0];
  expect(isDisabled(remove)).toBe(true);
  expect(isDisabled(ui.button("Add it"))).toBe(true);
  expect(isDisabled(addButton)).toBe(true);
  await ui.done();
  expect(settingsPuts(server.calls)).toEqual([]);
});

test("the Linux note shows only on bubblewrap with a provider at a loopback address", async () => {
  const onLinux = { "/api/status": { llm: "fake", sandbox: { kind: "bwrap" } } };
  fakeServer([ollama], [], [], onLinux);
  const loopback = await render();
  expect(loopback.text()).toContain("can reach this server on 127.0.0.1");
  expect(loopback.text()).toContain("could pull, delete or run models");
  await loopback.done();

  fakeServer([openai], [], [], onLinux);
  const remote = await render();
  expect(remote.text()).not.toContain("127.0.0.1.");
  await remote.done();

  fakeServer([ollama], [], [], { "/api/status": { llm: "fake", sandbox: { kind: "seatbelt" } } });
  const mac = await render();
  expect(mac.text()).not.toContain("can reach this server");
  await mac.done();
});
