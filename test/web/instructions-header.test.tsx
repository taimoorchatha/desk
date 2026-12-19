// The chat header's instructions line: the files a chat loaded, a changed one
// with Reload, an unapproved one with Review, and "Instructions off".
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { activeNotes, builtinNotes } from "../../src/awareness/notes.ts";
import type { StoredEvent } from "../../src/types.ts";
import { InstructionsHeader } from "../../src/web/packages/instructions/header.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const created: StoredEvent = { id: "e1", origin: "n", originSeq: 1, thread: "t1", type: "thread.created", v: 1, at: "0000000000001-000000", epoch: 0, data: { title: "T", model: "m", effort: "medium", system: "s", workspace: "/r/pkg" }, cursor: 1 };
const file = (label: string, state: string, changed = false) => ({ path: `/r/${label}`, label, state, changed, review: changed });
const realFetch = globalThis.fetch;
let status: object;
let listing: object;
let posted: string[];
let dom: ReturnType<typeof installDom>;
let root: any;

beforeEach(() => {
  posted = [];
  listing = { workspace: "/r/pkg", files: [] };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(url);
      return Response.json({ ok: true });
    }
    if (url === "/api/threads/t1/instructions") return Response.json(status);
    return Response.json(listing);
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  globalThis.fetch = realFetch;
});

async function mount() {
  const store = createStore();
  store.apply({ type: "event", event: created });
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}><InstructionsHeader thread="t1" /></StoreContext.Provider>));
}
const text = () => dom.container.textContent as string;
const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(at: any, match: (node: any) => boolean): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
}
const click = (label: string) => act(async () => propsOf(find(dom.container, (node) => node.tagName === "button" && node.textContent === label)).onClick());

test("names each loaded file, marks a cut one, and dims one not approved", async () => {
  status = { workspace: "/r/pkg", off: false, files: [file("your AGENTS.md", "loaded"), file("../AGENTS.md", "cut"), file("CLAUDE.md", "not approved")] };
  await mount();
  expect(text()).toBe("Instructions: your AGENTS.md · ../AGENTS.md (cut) · CLAUDE.md not approved · Review");
});

test("a changed file offers Reload, which posts once it is approved", async () => {
  status = { workspace: "/r/pkg", off: false, files: [file("../AGENTS.md", "loaded", true)] };
  await mount();
  expect(text()).toContain("../AGENTS.md changed since this chat began · Reload");
  listing = { workspace: "/r/pkg", files: [{ path: "/r/AGENTS.md", label: "../AGENTS.md", hash: "b".repeat(64), state: "changed", bytes: 20 }] };
  await click("Reload");
  expect(posted).toEqual([]);
  expect(text()).toContain("changed since you approved it. Use the new one");
  await click("Use the new one");
  expect(posted).toEqual(["/api/instructions/approve", "/api/threads/t1/instructions/reload"]);
});

test("Reload stays disabled from the click until its POST ends", async () => {
  status = { workspace: "/r/pkg", off: false, files: [file("../AGENTS.md", "loaded", true)] };
  let finish = () => {};
  const answered = new Promise<void>((resolve) => (finish = resolve));
  const plain = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") await answered;
    return plain(url, init);
  }) as typeof fetch;
  await mount();
  const reloadButton = () => propsOf(find(dom.container, (node) => node.tagName === "button" && node.textContent === "Reload"));
  await act(async () => void reloadButton().onClick());
  expect(reloadButton().disabled).toBe(true);
  await act(async () => finish());
  expect(posted).toEqual(["/api/threads/t1/instructions/reload"]);
  expect(reloadButton().disabled).toBe(false);
});

test("a chat started without instructions says so, and one with none shows nothing", async () => {
  status = { workspace: "/r/pkg", off: true, files: [] };
  await mount();
  expect(text()).toBe("Instructions off");
  await act(async () => root.unmount());
  dom.uninstall();
  status = { workspace: "/r/pkg", off: false, files: [] };
  await mount();
  expect(text()).toBe("");
});

test("desk_help explains instructions, and every new chat hears of them", () => {
  const note = activeNotes({}, builtinNotes, false).find((each) => each.topic === "instructions")!;
  expect(note.line).toBe("Instructions: approved AGENTS.md files start each new chat.");
  expect(note.help).toContain("read_file");
});
