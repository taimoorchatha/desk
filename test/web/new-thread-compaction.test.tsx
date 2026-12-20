// The New thread panel's "Compact automatically" checkbox (docs/spec/
// compaction.md, decision 17): it starts from settings.json's default, and the
// page tells desk right after the chat is made, only when the owner changed it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { refreshModels } from "../../src/web/models.ts";
import { NewThread } from "../../src/web/packages/threads/new-thread.tsx";
import { installDom } from "./dom.ts";
import { withThreadsPackage } from "./threads-new-kit.ts";

const models = [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 1, efforts: ["low", "high"] }];
const defaults = { model: "claude-sonnet-4-6", effort: "high", efforts: {}, workspace: "/home/me/work", title: "T", system: "s" };

const realFetch = globalThis.fetch;
let posted: { path: string; body: any }[];
let compaction: object;
let refuseChatSet: boolean;
let dom: ReturnType<typeof installDom>;
let root: any;
let leaveThreads: () => void;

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
  leaveThreads = withThreadsPackage();
  posted = [];
  compaction = {};
  refuseChatSet = false;
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path === "/api/models") return Response.json(models);
    if (path === "/api/connectors") return Response.json({ servers: [] });
    if (path === "/api/settings") return Response.json({ effective: { defaults }, file: { compaction }, problem: null, versions: [] });
    if (path === "/api/workspaces") return Response.json([]);
    if (path.startsWith("/api/folders")) return Response.json({ path: "/", parent: "/", home: "/home/me", entries: [], more: false });
    if (path === "/api/threads/t9/compaction" && refuseChatSet) return new Response("No such thread", { status: 404 });
    return Response.json({ id: "t9" });
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => root.unmount());
  const element = Object.getPrototypeOf(dom.container);
  delete element.getBoundingClientRect;
  delete element.contains;
  dom.uninstall();
  leaveThreads();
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
const box = () => all((node) => node.tagName === "label" && node.textContent.includes("Compact automatically"))[0];
const tick = () => all((node) => node.tagName === "input", box())[0];
const openPanel = () => act(async () => reactProps(caret()).onClick({}));
const start = () => act(async () => reactProps(button("Start")).onClick({}));

test("the box starts ticked, and a chat left alone sends nothing about it", async () => {
  await mount();
  await openPanel();
  expect(reactProps(tick()).checked).toBe(true);

  await start();

  expect(posted.map((each) => each.path)).toEqual(["/api/threads"]);
});

test("unticking posts auto false for the new chat, after it is made, and not with it", async () => {
  await mount();
  await openPanel();
  await act(async () => reactProps(tick()).onChange({ target: { checked: false } }));
  expect(reactProps(tick()).checked).toBe(false);

  await start();

  expect(posted.map((each) => each.path)).toEqual(["/api/threads", "/api/threads/t9/compaction"]);
  expect("autoCompaction" in posted[0]!.body).toBe(false);
  expect(posted[1]!.body).toEqual({ auto: false });
});

test("with settings.json off the box starts unticked, and ticking it posts auto true", async () => {
  compaction = { auto: false };
  await mount();
  await openPanel();
  expect(reactProps(tick()).checked).toBe(false);

  await act(async () => reactProps(tick()).onChange({ target: { checked: true } }));
  await start();

  expect(posted[1]).toEqual({ path: "/api/threads/t9/compaction", body: { auto: true } });
});

test("flipping the box and back sends nothing: it is the default again", async () => {
  await mount();
  await openPanel();
  await act(async () => reactProps(tick()).onChange({ target: { checked: false } }));
  await act(async () => reactProps(tick()).onChange({ target: { checked: true } }));

  await start();

  expect(posted).toHaveLength(1);
});

test("if desk refuses the setting, the chat still opens and the panel says so", async () => {
  refuseChatSet = true;
  await mount();
  await openPanel();
  await act(async () => reactProps(tick()).onChange({ target: { checked: false } }));

  await start();

  expect((globalThis as any).location.hash).toBe("#t-t9");
  expect(dom.container.textContent).toContain("The chat started, but its automatic compaction wasn't changed: No such thread");
});
