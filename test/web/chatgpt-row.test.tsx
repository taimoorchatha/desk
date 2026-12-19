// Settings' ChatGPT row: Continue with ChatGPT, the signed-in line, Manage usage,
// Sign out, Remove, and what each problem says. The routes it asks (status,
// sign-in, sign-out) are answered here as docs/spec/chatgpt.md gives them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { refreshModels, refreshProviders } from "../../src/web/models.ts";
import { ProvidersSection } from "../../src/web/packages/settings/providers.tsx";
import { installDom } from "./dom.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const chatgpt = { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: "https://api.openai.com/v1", hasKey: false, keySource: null, reachable: null, error: null, warning: null };
const signedIn = { signedIn: true, email: "t@example.com", planUse: true, error: null };
const signedOut = { signedIn: false, email: null, planUse: false, error: null };
const models = ["gpt-6.1-sol", "gpt-6.2-sol"].map((id) => ({ id, name: id, contextWindow: 1, efforts: [], provider: "chatgpt" }));
let assigned: string[];
let welcomed: string | null;

beforeEach(() => {
  assigned = [];
  welcomed = null;
  (globalThis as any).location = { assign: (url: string) => assigned.push(url) };
  (globalThis as any).localStorage = { getItem: () => welcomed, setItem: (_key: string, value: string) => (welcomed = value) };
});
afterEach(async () => {
  await emptyModelLists();
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
});

const presets = [
  { kind: "openai", name: "OpenAI", address: "https://api.openai.com/v1", key: "required", untested: true },
  { kind: "chatgpt", name: "ChatGPT", address: "https://api.openai.com/v1", key: "signin", untested: true },
];
function fakeServer(state: { status: object; signInAnswer?: object; file?: object; endpoints?: object[] }) {
  const calls: { method: string; url: string; body?: any }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/models") return Response.json(models);
    if (url === "/api/providers") return Response.json({ presets, endpoints: state.endpoints ?? [chatgpt] });
    if (url === "/api/settings" && !init?.method) return Response.json({ file: state.file ?? {}, problem: null });
    if (url === "/api/settings") state.file = JSON.parse(String(init?.body)).settings;
    if (url === "/api/status") return Response.json({ chatgpt: state.status });
    if (url === "/api/chatgpt/signin") return Response.json(state.signInAnswer ?? { url: "https://auth.openai.com/authorize?state=s" });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return calls;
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
  const click = (label: string) => act(async () => props(button(label)).onClick());
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, find, props, button, click, done };
}

test("signed out, the row says what it does and offers Continue with ChatGPT, with no key field and no Check", async () => {
  fakeServer({ status: signedOut });
  const ui = await render();
  expect(ui.text()).toContain("Uses your ChatGPT plan instead of a key.");
  expect(ui.button("Continue with ChatGPT")).toBeDefined();
  expect(ui.find((node) => node.tagName === "input" && ui.props(node).type === "password")).toHaveLength(0);
  expect(ui.button("Check")).toBeUndefined();
  await ui.done();
});

test("Continue with ChatGPT asks desk to start, then goes to the address desk gives", async () => {
  const calls = fakeServer({ status: signedOut });
  const ui = await render();
  await ui.click("Continue with ChatGPT");
  await ui.done();
  expect(calls.find((call) => call.url === "/api/chatgpt/signin")?.method).toBe("POST");
  expect(assigned).toEqual(["https://auth.openai.com/authorize?state=s"]);
});

test("an answer that isn't an https address is not gone to", async () => {
  fakeServer({ status: signedOut, signInAnswer: { url: "javascript:alert(1)" } });
  const ui = await render();
  await ui.click("Continue with ChatGPT");
  expect(assigned).toEqual([]);
  expect(ui.text()).toContain("desk gave no address to sign in at.");
  await ui.done();
});

test("signed in, the row shows the email, the plan, the model count and Manage usage in a new tab", async () => {
  fakeServer({ status: signedIn });
  const ui = await render();
  expect(ui.text()).toContain("t@example.com · Using ChatGPT plan · 2 models");
  const link = ui.find((node) => node.tagName === "a")[0];
  expect(ui.props(link)).toMatchObject({ href: "https://chatgpt.com/settings/usage", target: "_blank", rel: "noopener noreferrer" });
  expect(ui.button("Continue with ChatGPT")).toBeUndefined();
  await ui.done();
});

test("Sign out posts, then the row reads the status again", async () => {
  const state = { status: signedIn as object };
  const calls = fakeServer(state);
  const ui = await render();
  state.status = signedOut;
  await ui.click("Sign out");
  expect(calls.some((call) => call.method === "POST" && call.url === "/api/chatgpt/signout")).toBe(true);
  expect(ui.button("Continue with ChatGPT")).toBeDefined();
  expect(ui.text()).not.toContain("t@example.com");
  await ui.done();
});

test("a problem takes the place of the signed-in line, and the button comes back", async () => {
  fakeServer({ status: { ...signedOut, error: "You didn't allow desk." } });
  const ui = await render();
  expect(ui.text()).toContain("You didn't allow desk.");
  expect(ui.button("Continue with ChatGPT")).toBeDefined();
  await ui.done();

  fakeServer({ status: { signedIn: true, email: "t@example.com", planUse: false, error: null } });
  const noPlan = await render();
  expect(noPlan.text()).toContain("ChatGPT didn't allow plan use for desk.");
  expect(noPlan.button("Continue with ChatGPT")).toBeDefined();
  await noPlan.done();

  fakeServer({ status: { ...signedOut, error: "Sign in to ChatGPT again in Settings, Model providers." } });
  const ended = await render();
  expect(ended.text()).toContain("Sign in to ChatGPT again in Settings, Model providers.");
  await ended.done();
});

test("the one-time line shows until Got it, and is not shown again", async () => {
  fakeServer({ status: signedIn });
  const ui = await render();
  expect(ui.text()).toContain("Chats on ChatGPT use your ChatGPT plan, not an API key.");
  await ui.click("Got it");
  expect(ui.text()).not.toContain("Chats on ChatGPT use your ChatGPT plan");
  await ui.done();
  const again = await render();
  expect(again.text()).not.toContain("Chats on ChatGPT use your ChatGPT plan");
  await again.done();
});

// The one background switch is its own section (chatgpt-background.tsx), which saves chatgpt.background.
test("the row has no background switch of its own, so the page can't show two that disagree", async () => {
  const calls = fakeServer({ status: signedIn });
  const ui = await render();
  expect(ui.find((node) => node.tagName === "input" && ui.props(node).type === "checkbox")).toHaveLength(0);
  expect(ui.text()).not.toContain("run in the background");
  expect(calls.some((call) => call.method === "PUT")).toBe(false);
  await ui.done();
});

test("the dev fake's http loopback address is gone to, and no other http address is", async () => {
  const fakeAddress = "http://127.0.0.1:4331/api/accounts/authorize?state=s";
  fakeServer({ status: signedOut, signInAnswer: { url: fakeAddress } });
  const ui = await render();
  await ui.click("Continue with ChatGPT");
  expect(assigned).toEqual([fakeAddress]);
  await ui.done();

  assigned = [];
  fakeServer({ status: signedOut, signInAnswer: { url: "http://evil.example.com/authorize" } });
  const other = await render();
  await other.click("Continue with ChatGPT");
  expect(assigned).toEqual([]);
  expect(other.text()).toContain("desk gave no address to sign in at.");
  await other.done();
});

test("signed in without plan use, the owner can still sign out, and continue", async () => {
  const state = { status: { signedIn: true, email: "t@example.com", planUse: false, error: null } as object };
  const calls = fakeServer(state);
  const ui = await render();
  expect(ui.button("Continue with ChatGPT")).toBeDefined();
  state.status = signedOut;
  await ui.click("Sign out");
  expect(calls.some((call) => call.method === "POST" && call.url === "/api/chatgpt/signout")).toBe(true);
  await ui.done();
});

test("a sign-in on the dev fake says Test server", async () => {
  fakeServer({ status: { ...signedIn, testServer: true } });
  const fake = await render();
  expect(fake.text()).toContain("Test server");
  await fake.done();
  fakeServer({ status: signedIn });
  const real = await render();
  expect(real.text()).not.toContain("Test server");
  await real.done();
});

test("ChatGPT is added without an address field, under its fixed id, and offered only once", async () => {
  const calls = fakeServer({ status: signedOut, endpoints: [] });
  const ui = await render();
  const addForm = ui.find((node) => node.tagName === "form").slice(-1)[0];
  const optionNames = () => ui.find((node) => node.tagName === "option").map((node) => node.textContent);
  expect(optionNames()).toContain("ChatGPT (untested)");
  await act(async () => ui.props(ui.find((node) => node.tagName === "select")[0]).onChange({ target: { value: "chatgpt" } }));
  expect(ui.find((node) => node.tagName === "input" && ui.props(node)["aria-label"] === "Address")).toHaveLength(0);
  await act(async () => ui.props(addForm).onSubmit({ preventDefault() {} }));
  expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ settings: { endpoints: [{ id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: "https://api.openai.com/v1" }] } });
  await ui.done();
  fakeServer({ status: signedOut });
  const added = await render();
  expect(added.find((node) => node.tagName === "option").map((node) => node.textContent)).toEqual(["OpenAI (untested)"]);
  await added.done();
});

test("the row reads the status again after any action in the section, so it never shows an old state", async () => {
  const state = { status: signedIn as object };
  fakeServer(state);
  const ui = await render();
  expect(ui.text()).toContain("t@example.com");
  state.status = { ...signedOut, error: "Sign in to ChatGPT again in Settings, Model providers." };
  await ui.click("Refresh models");
  expect(ui.text()).toContain("Sign in to ChatGPT again in Settings, Model providers.");
  expect(ui.button("Continue with ChatGPT")).toBeDefined();
  await ui.done();
});

test("after ChatGPT is added the form moves to a kind that is still offered, so Add works at once", async () => {
  const state = { status: signedOut as object, endpoints: [] as object[] };
  const calls = fakeServer(state);
  const ui = await render();
  const select = () => ui.find((node) => node.tagName === "select")[0];
  await act(async () => ui.props(select()).onChange({ target: { value: "chatgpt" } }));
  await act(async () => ui.props(ui.find((node) => node.tagName === "form").slice(-1)[0]).onSubmit({ preventDefault() {} }));
  state.endpoints = [chatgpt];
  await ui.click("Refresh models");
  expect(ui.props(select()).value).toBe("openai");
  const address = ui.find((node) => node.tagName === "input" && ui.props(node)["aria-label"] === "Address")[0];
  expect(ui.props(address).value).toBe("https://api.openai.com/v1");
  const putsBefore = calls.filter((call) => call.method === "PUT").length;
  await act(async () => ui.props(ui.find((node) => node.tagName === "form").slice(-1)[0]).onSubmit({ preventDefault() {} }));
  expect(calls.filter((call) => call.method === "PUT").length).toBe(putsBefore + 1);
  await ui.done();
});
