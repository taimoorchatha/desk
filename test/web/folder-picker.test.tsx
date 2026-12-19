// The folder picker: Browse opens desk's folder browser, which goes in and up
// by click and by key, filters, and puts the chosen folder in the field.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { FolderPicker } from "../../src/web/folder-picker.tsx";
import { installDom } from "./dom.ts";

const entry = (name: string, extra: object = {}) => ({ name, git: false, hidden: false, ...extra });
const listings: Record<string, object> = {
  "/home/me": { path: "/home/me", parent: "/home", home: "/home/me", more: false, entries: [entry("code", { git: true }), entry("notes"), entry(".config", { hidden: true }), entry("desk-data", { own: true })] },
  "/home/me/code": { path: "/home/me/code", parent: "/home/me", home: "/home/me", more: false, entries: [entry("api"), entry("web", { git: true })] },
  "/home/me/code/web": { path: "/home/me/code/web", parent: "/home/me/code", home: "/home/me", more: false, entries: [] },
  "/home": { path: "/home", parent: "/", home: "/home/me", more: false, entries: [entry("me")] },
};
const realFetch = globalThis.fetch;
let asked: string[];
let chosen: string[];
let dom: ReturnType<typeof installDom>;
let root: any;

function Field() {
  const [value, setValue] = useState("");
  function onChange(path: string) {
    chosen.push(path);
    setValue(path);
  }
  return <FolderPicker label="Folder" value={value} shortcuts={[{ path: "/home/me/code", tag: "default" }]} onChange={onChange} />;
}

beforeEach(async () => {
  asked = [];
  chosen = [];
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/workspaces") return Response.json([{ path: "/home/me/code", threads: 2 }, { path: "/srv/app", threads: 1 }, { path: "/gone", threads: 1, problem: "/gone is not an existing folder" }]);
    // No path is home, as on the server.
    const path = new URL(url, "http://desk").searchParams.get("path");
    asked.push(path ?? "(home)");
    const listing = listings[path === null || path === "~" ? "/home/me" : path];
    return listing ? Response.json(listing) : new Response(`${path} doesn't exist`, { status: 400 });
  }) as any;
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<Field />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  globalThis.fetch = realFetch;
});

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(match: (node: any) => boolean, at: any = dom.container): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}
const button = (text: string) => find((node) => node.tagName === "button" && node.textContent === text);
const folders = () => find((node) => node.attributes?.["aria-label"] === "Folders").childNodes.map((li: any) => li.textContent);
const filter = () => find((node) => node.attributes?.["aria-label"] === "Filter folders");
const field = () => find((node) => node.tagName === "input" && !node.attributes?.["aria-label"]);
const click = (node: any, detail = 1) => act(async () => props(node).onClick({ detail }));
// Keys that went no further than the picker, which sits inside panels whose own Enter starts a thread.
let kept = 0;
const key = (name: string, target = filter()) => act(async () => props(find((node) => node.attributes?.role === "dialog")).onKeyDown({ key: name, target, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation: () => kept++ }));

test("Browse opens at home, lists folders with their git mark, greys desk's data and hides dot-folders", async () => {
  await click(button("Browse"));
  expect(asked).toEqual(["(home)"]);
  expect(folders()).toEqual(["codegit", "notes", "desk-datadesk's own data"]);
  expect(props(find((node) => node.tagName === "button" && node.textContent.startsWith("desk-data"))).disabled).toBe(true);
  await act(async () => props(find((node) => node.tagName === "label" && node.textContent.includes("Hidden")).childNodes[0]).onChange({ target: { checked: true } }));
  expect(folders()).toContain(".config");
});

test("a click goes in, a breadcrumb part goes back, and Use this folder fills the field", async () => {
  await click(button("Browse"));
  await click(button("codegit"));
  expect(folders()).toEqual(["api", "webgit"]);
  await click(button("home"));
  expect(asked.at(-1)).toBe("/home");
  await click(button("me"));
  await click(button("Use this folder"));
  expect(chosen).toEqual(["/home/me"]);
  expect(props(field()).value).toBe("/home/me");
  expect(find((node) => node.attributes?.role === "dialog")).toBeUndefined();
});

test("typing filters; arrows and Enter go in, Backspace on an empty filter goes up", async () => {
  await click(button("Browse"));
  await act(async () => props(filter()).onChange({ target: { value: "OT" } }));
  expect(folders()).toEqual(["notes"]);
  await act(async () => props(filter()).onChange({ target: { value: "" } }));
  await key("ArrowDown");
  await key("ArrowUp");
  await key("Enter");
  expect(asked.at(-1)).toBe("/home/me/code");
  await key("ArrowDown");
  await key("Enter");
  expect(asked.at(-1)).toBe("/home/me/code/web");
  expect(folders()).toEqual(["No folders here"]);
  await key("Backspace");
  expect(asked.at(-1)).toBe("/home/me/code");
  await key("Escape");
  expect(find((node) => node.attributes?.role === "dialog")).toBeUndefined();
  expect(chosen).toEqual([]);
  expect(kept).toBe(7);
});

test("shortcuts are the caller's then recent chats' usable folders; each goes to its folder", async () => {
  await click(button("Browse"));
  const shortcuts = find((node) => node.attributes?.class === "fp-shortcuts");
  expect(shortcuts.childNodes.map((each: any) => each.textContent)).toEqual(["Home", "codedefault", "app"]);
  await click(button("app"));
  expect(asked.at(-1)).toBe("/srv/app");
});

test("a typed path opens there, and a refusal shows its words", async () => {
  await click(button("Browse"));
  await click(button("codedefault"));
  expect(asked.at(-1)).toBe("/home/me/code");
  await click(button("Browse"));
  await act(async () => props(field()).onChange({ target: { value: "/nope" } }));
  await click(button("Browse"));
  expect(asked.at(-1)).toBe("/nope");
  expect(find((node) => node.attributes?.role === "dialog").textContent).toContain("/nope doesn't exist");
  await click(button("Home"));
  expect(asked.at(-1)).toBe("~");
  expect(folders()).toContain("notes");
});

test("a double-click's second click opens nothing, in the list or the crumbs", async () => {
  await click(button("Browse"));
  await click(button("codegit"));
  // What the pointer is over when the second click lands, after the redraw.
  await click(button("api"), 2);
  await click(button("me"), 2);
  expect(asked.at(-1)).toBe("/home/me/code");
  await click(button("home"));
  // A key on a focused button clicks with no count, and still opens.
  await click(button("me"), 0);
  expect(asked.at(-1)).toBe("/home/me");
});
