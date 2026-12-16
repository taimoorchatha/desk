// The thread list: renaming in place, archiving and restoring, and the
// drawer it becomes on a narrow screen.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: `${cursor}`.padStart(4, "0"), epoch: 0, data, cursor };
}
const created = (thread: string, title: string) => event(thread, "thread.created", { title, model: "m", effort: "medium", system: "s" });

const realFetch = globalThis.fetch;
let posted: { path: string; body: any }[];
let answer: () => Response;
let dom: ReturnType<typeof installDom>;
let root: any;
let store: Store;

beforeEach(async () => {
  posted = [];
  answer = () => Response.json({ ok: true });
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (!init?.body) return Response.json([]);
    posted.push({ path, body: JSON.parse(String(init.body)) });
    return answer();
  }) as any;
  store = createStore();
  store.apply({ type: "event", event: created("t1", "Plan the trip") });
  store.apply({ type: "synced", cursor });
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  globalThis.fetch = realFetch;
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(match: (node: any) => boolean, at: any = dom.container): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}
const link = (thread: string) => find((node) => node.tagName === "a" && node.attributes.href === `#t-${thread}`);
const input = () => find((node) => node.tagName === "input" && node.attributes["aria-label"] === "Thread name");
const button = (text: string) => find((node) => node.tagName === "button" && node.textContent === text);
const fire = (node: any, handler: string, e: object = {}) => act(async () => reactProps(node)[handler]({ preventDefault() {}, ...e }));
const key = (name: string) => ({ key: name, nativeEvent: { isComposing: false } });
const type = (text: string) => fire(input(), "onChange", { target: { value: text } });

test("a double-click renames in place: Enter posts the new title, and its event relabels the row", async () => {
  await fire(link("t1"), "onDoubleClick");
  expect(reactProps(input()).value).toBe("Plan the trip");
  await type("  Plan the Lisbon trip ");
  await fire(input(), "onKeyDown", key("Enter"));

  expect(posted).toEqual([{ path: "/api/threads/t1/rename", body: { title: "Plan the Lisbon trip" } }]);
  expect(input()).toBeUndefined();
  await act(async () => store.apply({ type: "event", event: event("t1", "thread.renamed", { title: "Plan the Lisbon trip" }) }));
  expect(link("t1").textContent).toBe("Plan the Lisbon trip");
});

test("Esc, leaving the field, or an unchanged title keeps the old name without posting", async () => {
  let prevented = false;
  await fire(link("t1"), "onDoubleClick");
  await type("Other");
  await fire(input(), "onKeyDown", { ...key("Escape"), preventDefault: () => (prevented = true) });
  expect(prevented).toBe(true);
  expect(input()).toBeUndefined();

  await fire(link("t1"), "onDoubleClick");
  await type("Other");
  await fire(input(), "onBlur");
  expect(input()).toBeUndefined();

  await fire(link("t1"), "onDoubleClick");
  await fire(input(), "onKeyDown", key("Enter"));
  expect(input()).toBeUndefined();
  expect(posted).toEqual([]);
  expect(link("t1").textContent).toBe("Plan the trip");
});

test("the row menu renames too, and a refusal is shown while the field stays open", async () => {
  answer = () => new Response("No such thread", { status: 404 });
  await fire(find((node) => node.attributes?.["aria-label"] === "Thread actions"), "onClick");
  await fire(button("Rename"), "onClick");
  await type("New name");
  await fire(input(), "onKeyDown", key("Enter"));

  expect(posted).toEqual([{ path: "/api/threads/t1/rename", body: { title: "New name" } }]);
  expect(input()).toBeDefined();
  expect(find((node) => node.attributes?.role === "alert").textContent).toBe("No such thread");
});

const menuItem = async (thread: string, text: string) => {
  await fire(find((node) => node.attributes?.["aria-label"] === "Thread actions", link(thread).parentNode), "onClick");
  await fire(button(text), "onClick");
};
const archivedSection = () => find((node) => node.tagName === "details" && node.attributes.class === "archived");

test("an archived thread leaves the list for a folded Archived section, and Restore brings it back", async () => {
  await act(async () => store.apply({ type: "event", event: created("t2", "Other") }));
  await menuItem("t1", "Archive");
  expect(posted).toEqual([{ path: "/api/threads/t1/archive", body: { archived: true } }]);
  expect(archivedSection()).toBeUndefined();

  await act(async () => store.apply({ type: "event", event: event("t1", "thread.archived", { archived: true }) }));
  expect(archivedSection().childNodes[0].textContent).toBe("Archived (1)");
  expect(find((node) => node.tagName === "a", archivedSection()).textContent).toBe("Plan the trip");
  expect(find((node) => node.tagName === "ul").textContent).not.toContain("Plan the trip");

  await menuItem("t1", "Restore");
  expect(posted.at(-1)).toEqual({ path: "/api/threads/t1/archive", body: { archived: false } });
  await act(async () => store.apply({ type: "event", event: event("t1", "thread.archived", { archived: false }) }));
  expect(archivedSection()).toBeUndefined();
  expect(find((node) => node.tagName === "ul").textContent).toContain("Plan the trip");
});

test("archiving a thread that replies shows the refusal on its row", async () => {
  answer = () => new Response("Stop the reply before archiving this thread", { status: 409 });
  await menuItem("t1", "Archive");
  expect(find((node) => node.attributes?.role === "alert").textContent).toBe("Stop the reply before archiving this thread");
  expect(archivedSection()).toBeUndefined();
});

const nav = () => find((node) => node.tagName === "nav");
const toggle = () => find((node) => node.attributes?.class === "drawer-toggle");

test("the Threads button opens the drawer with every thread, and picking one closes it", async () => {
  await act(async () => store.apply({ type: "event", event: created("t2", "Other") }));
  await act(async () => store.apply({ type: "event", event: event("t2", "thread.archived", { archived: true }) }));
  expect(nav().attributes["aria-label"]).toBe("Threads");
  expect(nav().attributes.class).toBe("sidebar");
  expect(toggle().attributes["aria-expanded"]).toBe("false");

  await fire(toggle(), "onClick");
  expect(nav().attributes.class).toBe("sidebar open");
  expect(toggle().attributes["aria-expanded"]).toBe("true");
  const drawer = find((node) => node.attributes?.class === "drawer");
  expect(find((node) => node.tagName === "a" && node.textContent === "Plan the trip", drawer)).toBeDefined();
  expect(find((node) => node.tagName === "a" && node.textContent === "Other", drawer)).toBeDefined();

  await fire(link("t1"), "onClick");
  expect(nav().attributes.class).toBe("sidebar");
});

test("a replying thread's dot says so to a screen reader", async () => {
  await act(async () => store.apply({ type: "event", event: event("t1", "execution.started", { executionId: "x" }) }));
  expect(find((node) => node.attributes?.class === "running").textContent).toBe("replying");
});

// Nothing here lays out, so these check the rules a 400 px screen relies on.
test("below 640 px the list is a vertical drawer, not a strip of tabs", async () => {
  const read = (path: string) => Bun.file(join(import.meta.dir, "../../src/web", path)).text();
  const narrow = (css: string) => css.slice(css.indexOf("@media (max-width: 640px)"));
  const core = narrow(await read("styles.css"));
  const own = narrow(await read("packages/threads/sidebar.css"));
  expect(core.slice(0, core.indexOf("\n}"))).not.toContain(".sidebar ul");
  expect(own).toContain(".sidebar .drawer { display: none;");
  expect(own).toContain(".sidebar.open .drawer { display: block; }");
});

test("Redact title, once confirmed, redacts the newest rename, and the row shows [redacted]", async () => {
  const toggleMenu = () => fire(find((node) => node.attributes?.["aria-label"] === "Thread actions"), "onClick");
  await toggleMenu();
  expect(button("Redact title")).toBeUndefined();
  await toggleMenu();

  const rename = event("t1", "thread.renamed", { title: "key sk-1" });
  await act(async () => store.apply({ type: "event", event: rename }));
  await menuItem("t1", "Redact title");
  await fire(button("Cancel"), "onClick");
  await fire(button("Redact title"), "onClick");
  expect(posted).toEqual([]);
  await fire(button("Redact for good"), "onClick");
  expect(posted).toEqual([{ path: "/api/threads/t1/redact", body: { eventId: rename.id, reason: "" } }]);

  await act(async () => store.apply({ type: "event", event: event("t1", "event.redacted", { target: rename.id, reason: "" }) }));
  expect(link("t1").textContent).toBe("[redacted]");
});
