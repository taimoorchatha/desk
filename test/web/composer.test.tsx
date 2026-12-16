// The composer as a browser drives it: drafts kept per tab, the Send and
// Queue buttons, and Enter on a touch screen.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { Composer } from "../../src/web/packages/chat-view/composer.tsx";
import "../../src/web/packages/index.ts";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
const saved = new Map<string, string>();
let touch = false;
let posted: { url: string; body: any }[] = [];
let answer: () => Response | Promise<Response> = () => Response.json({ ok: true });

beforeEach(() => {
  saved.clear();
  touch = false;
  posted = [];
  answer = () => Response.json({ ok: true });
  (globalThis as any).sessionStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  };
  (globalThis as any).matchMedia = (query: string) => ({ matches: touch && query === "(pointer: coarse)" });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return answer();
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).sessionStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}

const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

// Mounts a composer for thread t1 and gives back handles on its parts.
async function mount(running = false, store: Store = createStore()) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const props = { store, thread: "t1", running, events: [], autoFocus: false };
  // Packages other test files registered may put pickers beside the buttons; they read the store.
  const render = (events: StoredEvent[]) => root.render(<StoreContext.Provider value={store}><Composer {...props} events={events} /></StoreContext.Provider>);
  await act(async () => render([]));
  const textarea = () => propsOf(find(dom.container, (node) => node.tagName === "textarea"));
  const button = (label: string) => propsOf(find(dom.container, (node) => node.tagName === "button" && node.textContent === label));
  return {
    textarea,
    button,
    text: () => dom.container.textContent as string,
    type: (value: string) => act(async () => textarea().onChange({ target: { value } })),
    click: (label: string) => act(async () => button(label).onClick()),
    rerender: (events: StoredEvent[]) => act(async () => render(events)),
    async unmount() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}

test("a draft survives an unmount and remount, and Send posts it and clears it", async () => {
  const first = await mount();
  await first.type("half-written");
  await first.unmount();
  expect(saved.get("desk.draft.t1")).toBe("half-written");

  const second = await mount();
  expect(second.textarea().value).toBe("half-written");
  expect(second.textarea()["aria-label"]).toBe("Message");
  await second.click("Send");
  expect(posted).toEqual([{ url: "/api/threads/t1/messages", body: { text: "half-written", clientId: expect.any(String), delivery: "steer" } }]);
  expect(second.textarea().value).toBe("");
  expect(saved.has("desk.draft.t1")).toBe(false);
  await second.unmount();
});

test("while a reply runs, Send steers and Queue queues", async () => {
  const ui = await mount(true);
  await ui.type("now");
  await ui.click("Send");
  await ui.type("later");
  await ui.click("Queue");
  expect(posted.map((each) => each.body.delivery)).toEqual(["steer", "queue"]);
  await ui.unmount();
});

test("Send does nothing with an empty box, and a refused send keeps the draft", async () => {
  const ui = await mount();
  expect(ui.button("Send").disabled).toBe(true);
  answer = () => new Response("no", { status: 500 });
  await ui.type("keep me");
  await ui.click("Send");
  expect(ui.textarea().value).toBe("keep me");
  expect(saved.get("desk.draft.t1")).toBe("keep me");
  await ui.unmount();
});

test("on a touch screen Enter makes a new line; elsewhere it sends", async () => {
  const enter = { key: "Enter", shiftKey: false, altKey: false, nativeEvent: { isComposing: false }, defaultPrevented: false };
  const press = async (ui: Awaited<ReturnType<typeof mount>>) => {
    const event = { ...enter, preventDefault: () => (event.defaultPrevented = true) };
    await act(async () => ui.textarea().onKeyDown(event));
    return event.defaultPrevented;
  };
  touch = true;
  const phone = await mount();
  await phone.type("line one");
  expect(await press(phone)).toBe(false);
  expect(posted).toEqual([]);
  await phone.unmount();

  touch = false;
  const desktop = await mount();
  expect(await press(desktop)).toBe(true);
  expect(posted.map((each) => each.body.text)).toEqual(["line one"]);
  await desktop.unmount();
});

test("a refusal shows only the server's words; an unreachable desk, a plain sentence", async () => {
  const ui = await mount();
  answer = () => Response.json({ error: "this thread was deleted" }, { status: 400 });
  await ui.type("hello");
  await ui.click("Send");
  expect(ui.text()).toContain("this thread was deleted");
  expect(ui.text()).not.toContain("400");
  expect(ui.text()).not.toContain("Error");

  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  await ui.click("Send");
  expect(ui.text()).toContain("Can't reach desk. Is it running?");
  expect(ui.text()).not.toContain("Failed to fetch");
  await ui.unmount();
});

test("a send desk never answers keeps its words through a remount, and a resend reuses its clientId", async () => {
  answer = () => new Promise(() => {});
  const first = await mount();
  await first.type("an hour of careful writing");
  await first.click("Send");
  expect(first.textarea().value).toBe("");
  await first.unmount();

  answer = () => Response.json({ ok: true });
  const second = await mount();
  expect(second.textarea().value).toBe("an hour of careful writing");
  await second.click("Send");
  expect(posted.map((each) => each.body.clientId)).toEqual([posted[0]!.body.clientId, posted[0]!.body.clientId]);
  expect(saved.size).toBe(0);
  await second.unmount();
});

test("words typed while a send posts are kept after it, whether it fails or succeeds", async () => {
  let fail!: (err: Error) => void;
  answer = () => new Promise((_, reject) => (fail = reject));
  const ui = await mount();
  await ui.type("first message");
  await ui.click("Send");
  await ui.type("second thought");
  expect(saved.get("desk.draft.t1")).toBe("first message\nsecond thought");
  await act(async () => fail(new TypeError("Failed to fetch")));
  expect(ui.textarea().value).toBe("first message\nsecond thought");
  expect(saved.get("desk.draft.t1")).toBe("first message\nsecond thought");

  let ok!: (res: Response) => void;
  answer = () => new Promise((resolve) => (ok = resolve));
  await ui.type("third");
  await ui.click("Send");
  await ui.type("fourth");
  await act(async () => ok(Response.json({ ok: true })));
  expect(ui.textarea().value).toBe("fourth");
  expect(saved.get("desk.draft.t1")).toBe("fourth");
  await ui.unmount();
});

// Thread t1 in /home/me/ws-a, as the store knows it from the log.
function inWorkspace(): Store {
  const store = createStore();
  const data = { title: "New thread", model: "m", effort: "medium", system: "s", workspace: "/home/me/ws-a" };
  const at = "0000000000001-000000";
  store.apply({ type: "event", event: { id: "e1", origin: "n", originSeq: 1, thread: "t1", type: "thread.created", v: 1, at, epoch: 0, data, cursor: 1 } });
  return store;
}

test("/workspace <folder> moves the chat from the folder shown and posts no message", async () => {
  const ui = await mount(false, inWorkspace());
  await ui.type("/workspace ../b");
  await ui.click("Send");
  expect(posted).toEqual([{ url: "/api/threads/t1/workspace", body: { path: "../b", from: "/home/me/ws-a", keepRules: false } }]);
  expect(ui.textarea().value).toBe("");
  expect(saved.has("desk.draft.t1")).toBe(false);

  await ui.type("/workspace");
  await ui.click("Send");
  expect(posted.length).toBe(1);
  expect(ui.text()).toContain("This chat works in /home/me/ws-a. Type /workspace <folder> to move it.");
  await ui.unmount();
});

test("an unknown /word is sent as a message", async () => {
  const ui = await mount(false, inWorkspace());
  await ui.type("/unknown x");
  await ui.click("Send");
  expect(posted).toEqual([{ url: "/api/threads/t1/messages", body: { text: "/unknown x", clientId: expect.any(String), delivery: "steer" } }]);
  await ui.unmount();
});

test("a refused /workspace keeps the text and shows the server's words", async () => {
  answer = () => new Response("Wait for the reply to end before moving this chat to another folder.", { status: 409 });
  const ui = await mount(true, inWorkspace());
  await ui.type("/workspace ~/ws-b");
  await ui.click("Send");
  expect(posted.map((each) => each.url)).toEqual(["/api/threads/t1/workspace"]);
  expect(ui.textarea().value).toBe("/workspace ~/ws-b");
  expect(ui.text()).toContain("Wait for the reply to end before moving this chat to another folder.");
  await ui.unmount();
});

test("the bare /workspace line goes once the thread moves on or the owner types", async () => {
  const store = inWorkspace();
  const ui = await mount(false, store);
  const said = "This chat works in /home/me/ws-a.";
  await ui.type("/workspace");
  await ui.click("Send");
  expect(ui.text()).toContain(said);
  const data = { workspace: "/home/me/ws-b", previous: "/home/me/ws-a", by: "owner" };
  const moved: StoredEvent = { id: "e2", origin: "n", originSeq: 2, thread: "t1", type: "thread.workspace_changed", v: 1, at: "0000000000002-000000", epoch: 0, data, cursor: 2 };
  await ui.rerender([moved]);
  expect(ui.text()).not.toContain(said);

  await ui.type("/workspace");
  await ui.click("Send");
  expect(ui.text()).toContain("This chat works in");
  await ui.type("/w");
  expect(ui.text()).not.toContain("This chat works in");
  await ui.unmount();
});
