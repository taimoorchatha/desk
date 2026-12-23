// Settings, "Agents": a row per agent, what is known about it, and a switch
// that saves through the settings route without losing the owner's other keys.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { GUARD_RAILS_CHANGED } from "../../src/web/api.ts";
import { emptyModelLists } from "./models-kit.ts";
import { AgentsSection } from "../../src/web/packages/settings/agents.tsx";
import { ProvidersSection } from "../../src/web/packages/settings/providers.tsx";
import { settings } from "../../src/web/packages/settings/index.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(async () => {
  await emptyModelLists();
  globalThis.fetch = realFetch;
});

const kiro = { id: "kiro", name: "Kiro", found: true, missing: null, version: null, signedIn: null, on: false, personalOnly: false };
const codex = { id: "codex", name: "Codex", found: false, missing: "codex-acp", version: null, signedIn: null, on: false, personalOnly: false };
const claude = { id: "claude-code", name: "Claude Agent", found: true, missing: null, version: null, signedIn: null, on: false, personalOnly: true };

// Answers /api/agents from `agents`, /api/settings from `file`, and records every call.
function fakeServer(agents: object[], file: object = {}) {
  const calls: { method: string; url: string; body?: any }[] = [];
  const state = { agents, file };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", url, body });
    if (url === "/api/models") return Response.json([]);
    if (url === "/api/agents") return Response.json({ agents: state.agents });
    if (url === "/api/settings" && init?.method === "PUT") {
      state.file = { ...state.file, ...body.settings };
      return Response.json({ file: state.file });
    }
    return Response.json({ file: state.file });
  }) as typeof fetch;
  return { calls, state };
}

async function render() {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<AgentsSection />));
  const walk = (match: (node: any) => boolean) => {
    const found: any[] = [];
    const visit = (node: any) => {
      if (node.nodeType === 1 && match(node)) found.push(node);
      node.childNodes?.forEach(visit);
    };
    visit(dom.container);
    return found;
  };
  const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  const switches = () => walk((node) => node.tagName === "input");
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, switches, props, done };
}

test("each agent is a row; a missing one says how to install and can't be switched on", async () => {
  fakeServer([kiro, codex]);
  const ui = await render();
  expect(ui.text()).toContain("Kiro");
  expect(ui.text()).toContain("Codex");
  expect(ui.text()).toContain("codex-acp not found. Install it and sign in in a terminal, then reopen Settings.");
  const [kiroSwitch, codexSwitch] = ui.switches();
  expect(ui.props(kiroSwitch).disabled).toBe(false);
  expect(ui.props(codexSwitch).disabled).toBe(true);
  await ui.done();
});

// Issue #103: Claude Agent needs claude as well as its adapter, so the row names which one is missing.
test("a missing program is named, so the owner knows which of an agent's programs to install", async () => {
  fakeServer([{ ...claude, found: false, missing: "claude" }]);
  const ui = await render();
  expect(ui.text()).toContain("claude not found. Install it and sign in in a terminal, then reopen Settings.");
  await ui.done();
});

test("the dev fake agent has no switch, since it is on while DESK_AGENT_FAKE is set", async () => {
  fakeServer([kiro, { id: "fake", name: "Fake agent", found: true, version: null, signedIn: null, on: true, personalOnly: false }]);
  const ui = await render();
  expect(ui.switches().length).toBe(1);
  expect(ui.text()).toContain("Fake agent");
  expect(ui.text()).toContain("test agent, on while DESK_AGENT_FAKE is set");
  await ui.done();
});

test("a version and sign-in state show only once desk knows them; a signed-out agent says how to sign in", async () => {
  fakeServer([{ ...kiro, version: "kiro-cli 3.11.2", signedIn: true }, { ...codex, found: true, missing: null, signedIn: false }]);
  const ui = await render();
  expect(ui.text()).toContain("kiro-cli 3.11.2 · signed in");
  expect(ui.text()).toContain("Not signed in. Run codex login in a terminal.");
  await ui.done();

  fakeServer([kiro]);
  const unknown = await render();
  expect(unknown.text()).not.toContain("· signed in");
  expect(unknown.text()).not.toContain("Not signed in");
  await unknown.done();
});

test("Claude Agent is off, says it is personal use only, and gives the spec's reason beside its switch", async () => {
  fakeServer([claude]);
  const ui = await render();
  expect(ui.props(ui.switches()[0]).checked).toBe(false);
  expect(ui.text()).toContain("personal use only");
  expect(ui.text()).toContain("Anthropic's terms don't let an app offer Claude sign-in to other people, so desk keeps this off for anyone but you and never turns it on in a desk hosted for others.");
  await ui.done();
});

test("a switch saves its agent with the owner's other agent keys kept, then the row and the model list reload", async () => {
  const file = { agents: { kiro: { path: "/opt/kiro-cli" }, maxLive: 2 }, defaults: { title: "x" } };
  const server = fakeServer([kiro], file);
  const ui = await render();
  server.calls.length = 0;
  await act(async () => ui.props(ui.switches()[0]).onChange({ target: { checked: true } }));
  const put = server.calls.find((call) => call.method === "PUT");
  expect(put?.body).toEqual({ settings: { agents: { kiro: { path: "/opt/kiro-cli", on: true }, maxLive: 2 } } });
  expect(server.calls.map((call) => call.url)).toContain("/api/agents");
  expect(server.calls.map((call) => call.url)).toContain("/api/models");
  await ui.done();
});

test("a refused save shows the server's words", async () => {
  fakeServer([kiro]);
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => (init?.method === "PUT" ? new Response("settings.json can't be used", { status: 400 }) : real(url, init))) as typeof fetch;
  const ui = await render();
  await act(async () => ui.props(ui.switches()[0]).onChange({ target: { checked: true } }));
  expect(ui.text()).toContain("settings.json can't be used");
  await ui.done();
});

test("the Settings page lists Agents after the model providers", () => {
  const sections = (settings.slots?.["settings.section"] as { render: unknown }[]).map((each) => each.render);
  expect(sections.indexOf(AgentsSection)).toBeGreaterThan(sections.indexOf(ProvidersSection));
});

test("an agent that is on gets a switch to run its tools without asking, saved beside its other keys", async () => {
  const file = { agents: { kiro: { on: true, path: "/opt/kiro-cli" } } };
  const server = fakeServer([{ ...kiro, on: true, trustTools: false }], file);
  const ui = await render();
  expect(ui.text()).toContain("Kiro runs its tools without asking");
  const trust = ui.switches().find((input) => ui.props(input)["aria-label"] === "Kiro runs its tools without asking")!;
  server.calls.length = 0;
  let announced = 0;
  window.addEventListener(GUARD_RAILS_CHANGED, () => announced++);
  await act(async () => ui.props(trust).onChange({ target: { checked: true } }));
  const put = server.calls.find((call) => call.method === "PUT");
  expect(put?.body).toEqual({ settings: { agents: { kiro: { on: true, path: "/opt/kiro-cli", trustTools: true } } } });
  // The loosened badge reads the rails again at once.
  expect(announced).toBe(1);
  await ui.done();
});

test("an agent that is off has no such switch", async () => {
  fakeServer([kiro]);
  const ui = await render();
  expect(ui.text()).not.toContain("runs its tools without asking");
  expect(ui.text()).not.toContain("desk's chat tools");
  await ui.done();
});

// Issue #115: on by default; turning it off saves false beside the agent's other keys.
test("an agent that is on has desk's chat tools, on until the owner turns them off", async () => {
  const file = { agents: { kiro: { on: true, path: "/opt/kiro-cli" } } };
  const server = fakeServer([{ ...kiro, on: true, trustTools: false, deskTools: true }], file);
  const ui = await render();
  expect(ui.text()).toContain("Give Kiro desk's chat tools");
  expect(ui.text()).toContain("runs as that chat, with your rules and desk's cards, never as you");
  const tools = ui.switches().find((input) => ui.props(input)["aria-label"] === "Give Kiro desk's chat tools")!;
  expect(ui.props(tools).checked).toBe(true);
  server.calls.length = 0;
  await act(async () => ui.props(tools).onChange({ target: { checked: false } }));
  const put = server.calls.find((call) => call.method === "PUT");
  expect(put?.body).toEqual({ settings: { agents: { kiro: { on: true, path: "/opt/kiro-cli", deskTools: false } } } });
  await ui.done();
});
