// Searching threads from the sidebar: the box, the matches that replace the
// list (titles, then messages), and Mod+Shift+F.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToString } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { jumpDone, useJump } from "../../src/web/jump.ts";
import { onKeyDown } from "../../src/web/keys.ts";
import { threads } from "../../src/web/packages/threads/index.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { register, registeredIds, unregister } from "../../src/web/slots.tsx";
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
  answer = () => Response.json({ titles: [], messages: [{ thread: "t1", eventId: "e9", cursor: 9, at: Date.UTC(2026, 2, 4, 12), snippet: "the Lisbon ferry" }] });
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
function findAll(match: (node: any) => boolean, at: any = dom.container): any[] {
  const own = match(at) ? [at] : [];
  return [...own, ...[...(at.childNodes ?? [])].flatMap((child: any) => findAll(match, child))];
}
const box = () => find((node) => node.tagName === "input" && node.attributes["aria-label"] === "Search threads");
const type = (value: string) => act(async () => reactProps(box()).onChange({ target: { value } }));
const pause = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 300))));
const hit = () => find((node) => node.tagName === "a" && node.attributes.href === "#t-t1" && node.textContent.includes("ferry"));

test("typing words shows the matches in place of the list, with each thread's title", async () => {
  await type("lisbon ferry");
  await pause();
  expect(asked).toEqual(["/api/search?q=lisbon%20ferry"]);
  expect(hit().textContent).toBe("Plan the tripthe Lisbon ferryMar 4, 2026");
  expect(findAll((node) => node.tagName === "mark").map((node) => node.textContent)).toEqual(["Lisbon", "ferry"]);
  expect(find((node) => node.attributes?.["aria-label"] === "Thread name")).toBeUndefined();
});

test("chats whose title matches come first, then the messages, and a title opens its chat", async () => {
  answer = () =>
    Response.json({
      titles: [{ thread: "t2", title: "Lisbon packing list", at: Date.UTC(2026, 0, 2, 12) }],
      messages: [{ thread: "t1", eventId: "e9", cursor: 9, at: Date.UTC(2026, 2, 4, 12), snippet: "the Lisbon ferry" }],
    });
  await type("lisbon");
  await pause();
  const text = dom.container.textContent as string;
  expect(text.indexOf("Lisbon packing list")).toBeLessThan(text.indexOf("the Lisbon ferry"));
  expect(find((node) => node.attributes?.["aria-label"] === "Chats by title").textContent).toBe("Lisbon packing listJan 2, 2026");
  const title = find((node) => node.tagName === "a" && node.attributes.href === "#t-t2");
  await act(async () => reactProps(title).onClick({ preventDefault() {} }));
  expect(picked).toEqual(["t2"]);
});

test("each key press doesn't ask; only the pause after it does", async () => {
  await type("l");
  await type("li");
  await type("lis");
  await pause();
  expect(asked).toEqual(["/api/search?q=lis"]);
});

test("no matches and a refusal are said in words", async () => {
  answer = () => Response.json({ titles: [], messages: [] });
  await type("nothing");
  await pause();
  expect(dom.container.textContent).toContain("No matches.");
  answer = () => new Response("Search is off: this SQLite was built without FTS5", { status: 503 });
  await type("again");
  await pause();
  expect(dom.container.textContent).toContain("Search is off");
});

test("picking a match opens its thread at the message, and puts the list back", async () => {
  await type("Lisbon ferry");
  await pause();
  await act(async () => reactProps(hit()).onClick({ preventDefault() {} }));
  expect(picked).toEqual(["t1"]);
  // The chat that opens finds the message and the words to mark waiting for it.
  let waiting: unknown;
  const Probe = () => {
    waiting = useJump("t1");
    return null;
  };
  renderToString(<Probe />);
  expect(waiting).toEqual({ thread: "t1", eventId: "e9", cursor: 9, words: ["Lisbon", "ferry"] });
  jumpDone(waiting as any);
  expect(box().value ?? reactProps(box()).value).toBe("");
  expect(find((node) => node.attributes?.["aria-label"] === "Search results")).toBeUndefined();
});

test("Escape in the box clears it", async () => {
  await type("ferry");
  await act(async () => reactProps(box()).onKeyDown({ key: "Escape" }));
  expect(reactProps(box()).value).toBe("");
});

// Mod is Cmd on a Mac and Ctrl everywhere else, and the other key must not count.
const PLATFORMS = [
  { name: "a Mac", isMac: true, held: { metaKey: true, ctrlKey: false }, wrong: { metaKey: false, ctrlKey: true } },
  { name: "Linux and Windows", isMac: false, held: { metaKey: false, ctrlKey: true }, wrong: { metaKey: true, ctrlKey: false } },
];

// Another test file's import of packages/index.ts registers every built-in for
// the rest of the process, so the package is taken as found, whatever the file order.
async function pressSearchKeys(isMac: boolean, mods: { metaKey: boolean; ctrlKey: boolean }) {
  const wasRegistered = registeredIds().includes(threads.id);
  if (!wasRegistered) register(threads);
  (globalThis as any).location = { hash: "" };
  const focused: string[] = [];
  (document as any).querySelector = (selector: string) => ({ focus: () => void focused.push(selector) });
  const press = { code: "KeyF", ...mods, altKey: false, shiftKey: true, isComposing: false, defaultPrevented: false, target: { nodeName: "TEXTAREA" } };
  try {
    await act(async () => onKeyDown(Object.assign(press, { preventDefault: () => void (press.defaultPrevented = true) }) as any, createStore(), isMac));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))));
  } finally {
    if (!wasRegistered) unregister(threads.id);
    delete (globalThis as any).location;
  }
  return { took: press.defaultPrevented, focused };
}

for (const platform of PLATFORMS) {
  test(`Mod+Shift+F focuses the box on ${platform.name}, even from the message box`, async () => {
    const { took, focused } = await pressSearchKeys(platform.isMac, platform.held);
    expect(took).toBe(true);
    expect(focused).toEqual(['input[aria-label="Search threads"]']);
  });

  test(`on ${platform.name} the other platform's Mod does not focus the box`, async () => {
    const { took, focused } = await pressSearchKeys(platform.isMac, platform.wrong);
    expect(took).toBe(false);
    expect(focused).toEqual([]);
  });
}
