// The New thread split button: one click leaves everything to the server; the
// caret's panel starts from Settings' defaults and posts what was chosen.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { refreshModels } from "../../src/web/models.ts";
import { NewThread } from "../../src/web/packages/threads/new-thread.tsx";
import { installDom } from "./dom.ts";

const models = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 1, efforts: ["low", "medium", "high"] },
  { id: "plain", name: "Plain", contextWindow: 1, efforts: [] },
];
const defaults = { model: "claude-sonnet-4-6", effort: "max", efforts: { "claude-opus-5-5": "xhigh" }, workspace: "/home/me/work", title: "T", system: "s" };
const settings = { effective: { defaults }, file: {}, problem: null, versions: [] };
const realFetch = globalThis.fetch;
let posted: { path: string; body: any }[];
let saved: Map<string, string>;
let settingsFail: boolean;
let dom: ReturnType<typeof installDom>;
let root: any;
let onPointerDown: ((e: { target: unknown }) => void) | null;

beforeEach(async () => {
  posted = [];
  saved = new Map();
  settingsFail = false;
  onPointerDown = null;
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path === "/api/models") return Response.json(models);
    if (path === "/api/settings") {
      if (settingsFail) throw new Error("offline");
      return Response.json(settings);
    }
    return Response.json({ id: "t9" });
  }) as any;
  await refreshModels();
  dom = installDom();
  const doc = (globalThis as any).document;
  doc.addEventListener = (type: string, listener: any) => type === "pointerdown" && (onPointerDown = listener);
  doc.removeEventListener = (type: string) => type === "pointerdown" && (onPointerDown = null);
  // What the fake DOM lacks and the panel uses.
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ bottom: 40 });
  element.contains = function (node: any) {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  };
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<NewThread defaultWorkspace="/home/me" />));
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
function find(match: (node: any) => boolean, at: any = dom.container): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}
const button = (text: string) => find((node) => node.tagName === "button" && node.textContent === text);
const caret = () => find((node) => node.attributes?.["aria-label"] === "New thread options" && node.tagName === "button");
const panel = () => find((node) => node.attributes?.role === "dialog");
const field = (label: string) => find((node) => node.tagName === "label" && node.textContent.startsWith(label))?.childNodes[1];
const click = (node: any) => act(async () => reactProps(node).onClick({ detail: 1 }));
const enter = (target: any, isComposing = false) => ({ key: "Enter", target, nativeEvent: { isComposing }, preventDefault() {} });
const choose = (node: any, value: string) => act(async () => reactProps(node).onChange({ target: { value } }));

test("one click on New thread posts no folder, model or effort, and opens the thread", async () => {
  await click(button("New thread"));
  expect(posted).toEqual([{ path: "/api/threads", body: {} }]);
  expect(location.hash).toBe("#t-t9");
});

test("a double-click on New thread starts one thread, not two", async () => {
  const onClick = reactProps(button("New thread")).onClick;
  // The second click of a double-click, whether the first POST is still in
  // flight or has already finished.
  await act(async () => {
    onClick({ detail: 1 });
    onClick({ detail: 1 });
  });
  await act(async () => onClick({ detail: 2 }));
  expect(posted).toEqual([{ path: "/api/threads", body: {} }]);
  await click(button("New thread"));
  expect(posted).toHaveLength(2);
});

test("Start pressed twice while the first is in flight starts one thread", async () => {
  await click(caret());
  const onClick = reactProps(button("Start")).onClick;
  await act(async () => {
    onClick();
    onClick();
  });
  expect(posted).toHaveLength(1);
});

test("the panel starts from Settings' defaults, with the model's own effort, and posts all three", async () => {
  await click(caret());
  expect(reactProps(field("Folder")).value).toBe("/home/me/work");
  expect(reactProps(field("Model")).value).toBe("claude-sonnet-4-6");
  // The default effort, max, isn't one Sonnet 4.6 takes, so it falls back to high.
  expect(reactProps(field("Effort")).value).toBe("high");

  await choose(field("Model"), "claude-opus-5-5");
  expect(reactProps(field("Effort")).value).toBe("xhigh");
  await click(button("Start"));
  expect(posted).toEqual([{ path: "/api/threads", body: { workspace: "/home/me/work", model: "claude-opus-5-5", effort: "xhigh" } }]);
  expect(panel()).toBeUndefined();
});

test("Effort hides for a model that takes no levels, and none is posted", async () => {
  await click(caret());
  await choose(field("Model"), "plain");
  expect(field("Effort")).toBeUndefined();
  await click(button("Start"));
  expect(posted[0]!.body).toEqual({ workspace: "/home/me/work", model: "plain" });
});

test("when Settings can't be read, Start leaves every field to the server", async () => {
  settingsFail = true;
  await click(caret());
  expect(reactProps(field("Folder")).placeholder).toBe("/home/me");
  expect(field("Effort")).toBeUndefined();
  await click(button("Start"));
  expect(posted).toEqual([{ path: "/api/threads", body: {} }]);
});

test("Esc closes the panel and puts focus back on the caret", async () => {
  let focused: unknown = null;
  caret().focus = function () {
    focused = this;
  };
  await click(caret());
  const escape = { key: "Escape", target: field("Folder"), nativeEvent: { isComposing: false }, preventDefault() {} };
  await act(async () => reactProps(panel()).onKeyDown(escape));
  expect(panel()).toBeUndefined();
  expect(focused).toBe(caret());
  expect(posted).toEqual([]);
});

test("Enter on a select starts; Enter on a button is left to the button", async () => {
  await click(caret());
  const folderButton = find((node) => node.tagName === "button" && node.attributes.title === "/home/me/work");
  await act(async () => reactProps(panel()).onKeyDown(enter(folderButton)));
  expect(posted).toEqual([]);
  await act(async () => reactProps(panel()).onKeyDown(enter(field("Model"))));
  expect(posted).toEqual([{ path: "/api/threads", body: { workspace: "/home/me/work", model: "claude-sonnet-4-6", effort: "high" } }]);
});

test("Enter that confirms an IME candidate in Folder doesn't start", async () => {
  await click(caret());
  await act(async () => reactProps(panel()).onKeyDown(enter(field("Folder"), true)));
  expect(posted).toEqual([]);
  expect(panel()).toBeDefined();
});

test("a click outside closes the panel; a click inside doesn't", async () => {
  await click(caret());
  await act(async () => onPointerDown!({ target: field("Folder") }));
  expect(panel()).toBeDefined();
  await act(async () => onPointerDown!({ target: dom.container }));
  expect(panel()).toBeUndefined();
});

test("recent folders follow the default, newest first, at most 8, and a start adds its folder", async () => {
  const older = Array.from({ length: 9 }, (_, i) => `/r${i}`);
  saved.set("desk.recentFolders", JSON.stringify(["/home/me/work", ...older]));
  await click(caret());
  const listed = find((node) => node.tagName === "ul").childNodes.map((li: any) => li.childNodes[0].attributes.title);
  expect(listed).toEqual(["/home/me/work", "/r0", "/r1", "/r2", "/r3", "/r4", "/r5", "/r6"]);

  await click(find((node) => node.attributes?.title === "/r3"));
  expect(reactProps(field("Folder")).value).toBe("/r3");
  await click(button("Start"));
  expect(JSON.parse(saved.get("desk.recentFolders")!)).toEqual(["/r3", "/home/me/work", "/r0", "/r1", "/r2", "/r4", "/r5", "/r6"]);
});

test("recent folders edited by hand keep only their paths, and a broken file is ignored", async () => {
  const listed = () => find((node) => node.tagName === "ul").childNodes.map((li: any) => li.childNodes[0].attributes.title);
  saved.set("desk.recentFolders", JSON.stringify(["/ok", 7, null]));
  await click(caret());
  expect(listed()).toEqual(["/home/me/work", "/ok"]);
  await click(caret());
  saved.set("desk.recentFolders", "not json");
  await click(caret());
  expect(listed()).toEqual(["/home/me/work"]);
});

test("pointing at New thread names the model it starts with, read fresh each time", async () => {
  const point = () => act(async () => reactProps(button("New thread")).onPointerEnter());
  await point();
  expect(button("New thread").attributes.title).toBe("Starts with Claude Sonnet 4.6");
  // A model picked in a chat since: the server's effective default is now that one.
  settings.effective.defaults = { ...defaults, model: "claude-opus-5-5" };
  await point();
  expect(button("New thread").attributes.title).toBe("Starts with Claude Opus 5.5");
  // One this page doesn't list is left to the server, so the button names none.
  settings.effective.defaults = { ...defaults, model: "gone" };
  await point();
  expect(button("New thread").attributes.title).toBeUndefined();
  settings.effective.defaults = defaults;
});
