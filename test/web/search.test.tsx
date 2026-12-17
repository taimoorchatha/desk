// Searching threads from the sidebar: the box, the matches that replace the
// list, and Mod+Shift+F.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { onKeyDown } from "../../src/web/keys.ts";
import { threads } from "../../src/web/packages/threads/index.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { register, unregister } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
let asked: string[];
let answer: () => Response;
let dom: ReturnType<typeof installDom>;
let root: any;
let picked: string[];

const created: StoredEvent = { id: "e1", origin: "n", originSeq: 1, thread: "t1", type: "thread.created", v: 1, at: "0001", epoch: 0, cursor: 1, data: { title: "Plan the trip", model: "m", effort: "medium", system: "s" } };

beforeEach(async () => {
  asked = [];
  picked = [];
  answer = () => Response.json([{ thread: "t1", eventId: "e9", snippet: "the Lisbon ferry" }]);
  globalThis.fetch = (async (path: string) => {
    if (!path.startsWith("/api/search")) return Response.json([]);
    asked.push(path);
    return answer();
  }) as any;
  const store = createStore();
  store.apply({ type: "event", event: created });
  store.apply({ type: "synced", cursor: 1 });
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  const onThreadClick = (thread: string) => void picked.push(thread);
  await act(async () => root.render(<Sidebar store={store} active={null} defaultWorkspace="/w" version="" onThreadClick={onThreadClick} />));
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
const box = () => find((node) => node.tagName === "input" && node.attributes["aria-label"] === "Search threads");
const type = (value: string) => act(async () => reactProps(box()).onChange({ target: { value } }));
const pause = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 300))));
const hit = () => find((node) => node.tagName === "a" && node.attributes.href === "#t-t1" && node.textContent.includes("ferry"));

test("typing words shows the matches in place of the list, with each thread's title", async () => {
  await type("lisbon ferry");
  await pause();
  expect(asked).toEqual(["/api/search?q=lisbon%20ferry"]);
  expect(hit().textContent).toBe("Plan the tripthe Lisbon ferry");
  expect(find((node) => node.attributes?.["aria-label"] === "Thread name")).toBeUndefined();
});

test("each key press doesn't ask; only the pause after it does", async () => {
  await type("l");
  await type("li");
  await type("lis");
  await pause();
  expect(asked).toEqual(["/api/search?q=lis"]);
});

test("no matches and a refusal are said in words", async () => {
  answer = () => Response.json([]);
  await type("nothing");
  await pause();
  expect(dom.container.textContent).toContain("No matches.");
  answer = () => new Response("Search is off: this SQLite was built without FTS5", { status: 503 });
  await type("again");
  await pause();
  expect(dom.container.textContent).toContain("Search is off");
});

test("picking a match opens its thread and puts the list back", async () => {
  await type("ferry");
  await pause();
  await act(async () => reactProps(hit()).onClick({ preventDefault() {} }));
  expect(picked).toEqual(["t1"]);
  expect(box().value ?? reactProps(box()).value).toBe("");
  expect(find((node) => node.attributes?.["aria-label"] === "Search results")).toBeUndefined();
});

test("Escape in the box clears it", async () => {
  await type("ferry");
  await act(async () => reactProps(box()).onKeyDown({ key: "Escape" }));
  expect(reactProps(box()).value).toBe("");
});

test("Mod+Shift+F focuses the box, even from the message box", async () => {
  register(threads);
  (globalThis as any).location = { hash: "" };
  const focused: string[] = [];
  (document as any).querySelector = (selector: string) => ({ focus: () => void focused.push(selector) });
  const press = { code: "KeyF", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, defaultPrevented: false, target: { nodeName: "TEXTAREA" } };
  await act(async () => onKeyDown(Object.assign(press, { preventDefault: () => void (press.defaultPrevented = true) }) as any, createStore(), true));
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))));
  unregister("threads");
  delete (globalThis as any).location;
  expect(press.defaultPrevented).toBe(true);
  expect(focused).toEqual(['input[aria-label="Search threads"]']);
});
