// A chat on an agent (docs/spec/acp.md, decisions 7 to 9): the picker's
// "Agents" group, the chat's own line, the hidden branch buttons, and the
// composer's notice when the agent isn't available.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { groupByProvider, groupLabel, refreshModels, refreshProviders } from "../../src/web/models.ts";
import { sectionsFor } from "../../src/web/model-picker.tsx";
import { BranchActions } from "../../src/web/packages/branches/actions.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";
import { modelButton, modelRows, openModels } from "./model-picker-kit.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const claude = { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low", "high"] };
const kiro = { id: "kiro", name: "Kiro", contextWindow: 0, efforts: [], provider: "kiro", tools: "native", note: "Kiro's own agent, tools and history" };
const codex = { id: "codex", name: "Codex", contextWindow: 0, efforts: [], provider: "codex", tools: "native", note: "Codex's own agent, tools and history" };
let models: object[];

beforeEach(async () => {
  models = [claude, kiro, codex];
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
    expect(modelButton(container).textContent).toBe("KiroAgent");
    await openModels(container);
    expect(modelRows(container)).toEqual([["Kiro", false], ["Codex", true], ["Claude Opus 5.5", true]]);
  });
  const html = render(created("kiro", "kiro"));
  expect(html).not.toContain('aria-label="Effort"');
  expect(html).toContain("Kiro&#x27;s own agent, tools and history");
});

test("an agent that is switched off still shows no effort picker for its chat", async () => {
  models = [claude];
  await refreshModels();
  expect(render(created("kiro", "kiro"))).not.toContain('aria-label="Effort"');
});

test("the chat says what it runs on, and a Claude chat says nothing", () => {
  expect(render(created("kiro", "kiro"))).toContain("Runs on Kiro, with its own tools and history.");
  expect(render(created("claude-opus-5-5"))).not.toContain("Runs on");
});

test("the messages are marked as an agent chat so branch buttons hide, and a Claude chat's are not", () => {
  expect(render(created("kiro", "kiro"))).toContain('class="messages agent-chat"');
  expect(render(created("claude-opus-5-5"))).not.toContain("agent-chat");
});

test("chat.css hides exactly the titles BranchActions gives its buttons", async () => {
  const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/chat-view/chat.css")).text();
  const selector = /\.agent-chat \.safety-action button\[title\$="([^"]+)"\]/.exec(css);
  expect(selector).not.toBeNull();

  const owners = { ...created("kiro", "kiro"), id: "m1", type: "msg.user", data: { text: "hi", clientId: "c" } };
  const store = createStore();
  store.apply({ type: "event", event: owners });
  const markup = renderToStaticMarkup(
    <StoreContext.Provider value={store}>
      <BranchActions event={owners} events={[owners]} />
    </StoreContext.Provider>,
  );
  const titles = [...markup.matchAll(/<button title="([^"]+)"/g)].map((match) => match[1]!);
  expect(titles.length).toBe(2);
  for (const title of titles) expect(title.endsWith(selector![1]!)).toBe(true);
});

test("an agent that is off or gone leaves the chat readable and says to turn it on in Settings", async () => {
  models = [claude];
  await refreshModels();
  const html = render(created("kiro", "kiro"));
  expect(html).toContain("This chat&#x27;s agent, Kiro, isn&#x27;t available. Turn it on in Settings, <a href=\"#settings\">Agents</a>.");
  expect(html).not.toContain("<textarea");
});

test("an agent that is on takes messages, and nothing is claimed before the model list has loaded", async () => {
  expect(render(created("kiro", "kiro"))).toContain("<textarea");
  await emptyModelLists();
  const html = render(created("kiro", "kiro"));
  expect(html).toContain("<textarea");
  expect(html).not.toContain("isn&#x27;t available");
});
