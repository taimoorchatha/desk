// The New thread panel lists the connectors that are on and connected, all
// ticked. Unticking one sends the ticked ids; leaving all ticked sends none, so
// the server uses every connector that is on.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { refreshModels } from "../../src/web/models.ts";
import { NewThread } from "../../src/web/packages/threads/new-thread.tsx";
import { installDom } from "./dom.ts";

const models = [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 1, efforts: ["low", "high"] }];
const defaults = { model: "claude-sonnet-4-6", effort: "high", efforts: {}, workspace: "/home/me/work", title: "T", system: "s" };
const server = (id: string, name: string, extra: object = {}) => ({ id, name, kind: "remote", on: true, connected: true, workspace: null, tools: { on: 1, total: 1, changed: 0 }, error: null, ...extra });

const realFetch = globalThis.fetch;
let posted: { path: string; body: any }[];
let connectors: object[];
let dom: ReturnType<typeof installDom>;
let root: any;

async function mount() {
  await refreshModels();
  dom = installDom();
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ bottom: 40 });
  element.contains = () => false;
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<NewThread defaultWorkspace="/home/me" />));
}

beforeEach(() => {
  posted = [];
  connectors = [];
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path === "/api/models") return Response.json(models);
    if (path === "/api/connectors") return Response.json({ servers: connectors });
    if (path === "/api/settings") return Response.json({ effective: { defaults }, file: {}, problem: null, versions: [] });
    if (path === "/api/workspaces") return Response.json([]);
    if (path.startsWith("/api/folders")) return Response.json({ path: "/", parent: "/", home: "/home/me", entries: [], more: false });
    return Response.json({ id: "t9" });
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => root.unmount());
  const element = Object.getPrototypeOf(dom.container);
  delete element.getBoundingClientRect;
  delete element.contains;
  dom.uninstall();
  globalThis.fetch = realFetch;
  for (const name of ["localStorage", "location"]) delete (globalThis as any)[name];
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function all(match: (node: any) => boolean, at: any = dom.container, found: any[] = []): any[] {
  if (match(at)) found.push(at);
  for (const child of at.childNodes ?? []) all(match, child, found);
  return found;
}
const button = (text: string) => all((node) => node.tagName === "button" && node.textContent === text)[0];
const caret = () => all((node) => node.attributes?.["aria-label"] === "New thread options")[0];
const ticks = () => all((node) => node.tagName === "input", all((node) => node.attributes?.class === "nt-connectors")[0] ?? { childNodes: [] });
const openPanel = () => act(async () => reactProps(caret()).onClick({}));

test("no connectors connected, no list in the panel", async () => {
  connectors = [server("gone", "Gone", { connected: false }), server("off", "Off", { on: false })];
  await mount();
  await openPanel();
  expect(ticks().length).toBe(0);
  await act(async () => reactProps(button("Start")).onClick({}));
  expect(posted[0]!.body.connectors).toBeUndefined();
});

test("each connector that is on and connected is ticked; all ticked sends no list", async () => {
  connectors = [server("notion", "Notion"), server("wiki", "Wiki")];
  await mount();
  await openPanel();
  expect(ticks().map((tick) => reactProps(tick).checked)).toEqual([true, true]);
  await act(async () => reactProps(button("Start")).onClick({}));
  expect(posted[0]!.path).toBe("/api/threads");
  expect("connectors" in posted[0]!.body).toBe(false);
});

test("unticking one sends the ticked ids, and ticking it again sends none", async () => {
  connectors = [server("notion", "Notion"), server("wiki", "Wiki")];
  await mount();
  await openPanel();
  await act(async () => reactProps(ticks()[0]).onChange({}));
  await act(async () => reactProps(button("Start")).onClick({}));
  expect(posted[0]!.body.connectors).toEqual(["wiki"]);

  await openPanel();
  await act(async () => reactProps(ticks()[0]).onChange({}));
  await act(async () => reactProps(ticks()[0]).onChange({}));
  await act(async () => reactProps(button("Start")).onClick({}));
  expect("connectors" in posted[1]!.body).toBe(false);
});

test("every connector unticked starts a chat with none", async () => {
  connectors = [server("notion", "Notion")];
  await mount();
  await openPanel();
  await act(async () => reactProps(ticks()[0]).onChange({}));
  await act(async () => reactProps(button("Start")).onClick({}));
  expect(posted[0]!.body.connectors).toEqual([]);
});

// "New chat under this one" from the keyboard replaces the open panel with a
// fresh one, which has no choice made. What the boxes show must be what is sent.
test("a panel opened again for another parent starts all ticked, and sends what it shows", async () => {
  connectors = [server("notion", "Notion"), server("wiki", "Wiki")];
  await refreshModels();
  dom = installDom();
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ bottom: 40 });
  element.contains = () => false;
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  const under = { id: "p1", title: "Plan", folder: "/home/me/work", model: "claude-sonnet-4-6", effort: "high" };
  await act(async () => root.render(<NewThread defaultWorkspace="/home/me" under={{ ...under, request: 1 }} />));
  await act(async () => reactProps(ticks()[0]).onChange({}));
  expect(ticks().map((tick) => reactProps(tick).checked)).toEqual([false, true]);

  await act(async () => root.render(<NewThread defaultWorkspace="/home/me" under={{ ...under, id: "p2", title: "Other", request: 2 }} />));
  expect(ticks().map((tick) => reactProps(tick).checked)).toEqual([true, true]);
  await act(async () => reactProps(button("Start")).onClick({}));
  expect(posted[0]!.body.parent).toBe("p2");
  expect("connectors" in posted[0]!.body).toBe(false);
});
