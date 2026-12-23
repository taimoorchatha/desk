// A chat on an agent (docs/spec/acp.md, decisions 7 to 9): the picker's
// "Agents" group, the chat's own line, the branch buttons, and the
// composer's notice when the agent isn't available.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { groupByProvider, groupLabel, refreshModels, refreshProviders } from "../../src/web/models.ts";
import { sectionsFor } from "../../src/web/model-picker.tsx";
import { tangentCommands } from "../../src/web/packages/tangents/commands.ts";
import { panelCommands } from "../../src/web/packages/tangents/keys.ts";
import { Tangents } from "../../src/web/packages/tangents/panel.tsx";
import { closePanel, panelOf } from "../../src/web/packages/tangents/state.ts";
import { BranchActions } from "../../src/web/packages/branches/actions.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";
import { modelButton, modelRows, openModels } from "./model-picker-kit.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const claude = { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low", "high"] };
const kiro = { id: "kiro", name: "Kiro", contextWindow: 0, efforts: [], provider: "kiro", tools: "native", note: "Kiro's own agent, tools and history" };
const claudeAgent = { id: "claude-code", name: "Claude Agent", contextWindow: 0, efforts: [], provider: "claude-code", tools: "native", note: "Claude Agent own tools and history" };
const codex = { id: "codex", name: "Codex", contextWindow: 0, efforts: [], provider: "codex", tools: "native", note: "Codex's own agent, tools and history" };
let models: object[];

beforeEach(async () => {
  models = [claude, kiro, codex, claudeAgent];
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  globalThis.fetch = (async (path: string) => {
    if (path === "/api/models") return Response.json(models);
    if (path === "/api/providers") return Response.json({ presets: [], endpoints: [] });
    return Response.json({ ok: true });
  }) as any;
  await refreshModels();
  await refreshProviders();
});

afterEach(async () => {
  await emptyModelLists();
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  globalThis.fetch = realFetch;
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

test("every agent sits in one group named Agents, after the model providers", () => {
  const groups = groupByProvider([claude, kiro, codex] as any);
  expect(groups.map((group) => group.models.map((model) => model.id))).toEqual([["claude-opus-5-5"], ["kiro", "codex"]]);
  expect(groupLabel(groups[1]!.provider, "")).toBe("Agents");
});

test("in a Claude chat the Agents group is greyed out with why; in a Kiro chat only the other agent is", () => {
  const inClaude = sectionsFor({ models: [claude, kiro, codex] as any, providers: null, pinned: "anthropic", query: "", recent: [] });
  const agents = inClaude.find((section) => section.label === "Agents")!;
  expect(agents.note).toBe("Start a new chat to use Agents");
  expect(agents.rows.map((row) => row.disabled)).toEqual([true, true]);

  const inKiro = sectionsFor({ models: [claude, kiro, codex] as any, providers: null, pinned: "kiro", query: "", recent: [] });
  const group = inKiro.find((section) => section.label === "Agents")!;
  expect(group.note).toBeNull();
  expect(group.rows.map((row) => [row.name, row.disabled])).toEqual([["Kiro", false], ["Codex", true]]);
});

test("a Kiro chat's picker lists Kiro first with no effort picker and its note", async () => {
  await inChat(created("kiro", "kiro"), async (container) => {
    expect(modelButton(container).textContent).toBe("Kiro");
    await openModels(container);
    expect(modelRows(container)).toEqual([["Kiro", false], ["Codex", true], ["Claude Agent", true], ["Claude Opus 5.5", true]]);
  });
  const html = render(created("kiro", "kiro"));
  expect(html).not.toContain('aria-label="Effort"');
  expect(html).toContain("Kiro&#x27;s own agent, tools and history");
});

// The composer is drawn for an agent missing from the list only while the list is empty.
test("an agent missing from an empty model list shows no effort picker for its chat", async () => {
  await emptyModelLists();
  const html = render(created("kiro", "kiro"));
  expect(html).toContain("<textarea");
  expect(html).not.toContain('aria-label="Effort"');
});

test("the button names an agent once: Claude Agent is not Claude AgentAgent", async () => {
  await inChat(created("claude-code", "claude-code"), async (container) => {
    expect(modelButton(container).textContent).toBe("Claude Agent");
  });
});

test("an agent chat has the Permissions select too, since YOLO caps its turns", () => {
  expect(render(created("kiro", "kiro"))).toContain('aria-label="Permissions"');
  expect(render(created("claude-opus-5-5"))).toContain('aria-label="Permissions"');
});

test("/btw, /subtask and the selection command answer with why in an agent chat, and post nothing", async () => {
  const store = createStore();
  store.apply({ type: "event", event: created("kiro", "kiro") });
  const posted: string[] = [];
  globalThis.fetch = (async (url: string) => (posted.push(url), Response.json({ ok: true }))) as any;
  const commands = [...tangentCommands, ...panelCommands].filter((command) => ["tangents.btw", "tangents.subtask", "tangents.open", "tangents.selection"].includes(command.id));
  expect(commands.length).toBe(4);
  for (const command of commands) {
    const answer = await command.run({ store, thread: "t1" }, "what is this?");
    expect(answer).toBe("This chat runs on Kiro, which keeps its own history, so it can't take a side question or subtask.");
  }
  expect(posted).toEqual([]);
  expect(panelOf("t1").open).toBe(false);
  closePanel("t1");
});

test("the tangents header draws no ask-about-selection mark in an agent chat", () => {
  const draw = (event: StoredEvent) => {
    const store = createStore();
    store.apply({ type: "event", event });
    return renderToStaticMarkup(<StoreContext.Provider value={store}><Tangents thread="t1" /></StoreContext.Provider>);
  };
  expect(draw(created("kiro", "kiro"))).toBe("");
  expect(draw(created("claude-opus-5-5"))).toContain("<span hidden");
});

test("a Claude chat still posts /btw", async () => {
  const store = createStore();
  store.apply({ type: "event", event: created("claude-opus-5-5") });
  const posted: string[] = [];
  globalThis.fetch = (async (url: string) => (posted.push(url), Response.json({ thread: "b1" }))) as any;
  await tangentCommands.find((command) => command.slash === "btw")!.run({ store, thread: "t1" }, "what is this?");
  expect(posted).toEqual(["/api/threads/t1/btw"]);
  closePanel("t1");
});

test("the chat says what it runs on, and a Claude chat says nothing", () => {
  expect(render(created("kiro", "kiro"))).toContain("Runs on Kiro, with its own tools and history.");
  expect(render(created("claude-opus-5-5"))).not.toContain("Runs on");
});

// A branch of an agent chat opens a new session that carries what came before (#117).
test("an agent chat shows Edit and Retry on the owner's messages, as any chat does", async () => {
  const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/chat-view/chat.css")).text();
  expect(css).not.toContain("safety-action button");

  const owners = { ...created("kiro", "kiro"), id: "m1", type: "msg.user", data: { text: "hi", clientId: "c" } };
  const store = createStore();
  store.apply({ type: "event", event: created("kiro", "kiro") });
  store.apply({ type: "event", event: owners });
  const markup = renderToStaticMarkup(
    <StoreContext.Provider value={store}>
      <BranchActions event={owners} events={[owners]} />
    </StoreContext.Provider>,
  );
  expect(markup).toContain(">Edit in new branch</button>");
  expect(markup).toContain(">Retry in new branch</button>");
  expect(render(created("kiro", "kiro"))).not.toContain("agent-chat");
});

test("a workflow's agent shows no branch buttons: the chat it works for has them", () => {
  const agent = { ...created("kiro", "kiro"), data: { title: "T", model: "kiro", effort: "high", system: "s", provider: "kiro", parent: { thread: "main", by: "workflow", depth: 1 } } };
  const asked = { ...created("kiro", "kiro"), id: "m2", type: "msg.user", data: { text: "hi", clientId: "c" } };
  const store = createStore();
  store.apply({ type: "event", event: agent });
  store.apply({ type: "event", event: asked });
  const markup = renderToStaticMarkup(
    <StoreContext.Provider value={store}>
      <BranchActions event={asked} events={[asked]} />
    </StoreContext.Provider>,
  );
  expect(markup).toBe("");
});

test("an agent that is off or gone leaves the chat readable and says to turn it on in Settings", async () => {
  models = [claude];
  await refreshModels();
  const html = render(created("kiro", "kiro"));
  expect(html).toContain("This chat&#x27;s agent, Kiro, isn&#x27;t available. Turn it on in Settings, <a href=\"#settings/agents\">Agents</a>.");
  expect(html).not.toContain("<textarea");
});

test("an agent that is on takes messages, and nothing is claimed before the model list has loaded", async () => {
  expect(render(created("kiro", "kiro"))).toContain("<textarea");
  await emptyModelLists();
  const html = render(created("kiro", "kiro"));
  expect(html).toContain("<textarea");
  expect(html).not.toContain("isn&#x27;t available");
});
