// Approval cards, rendered in the pane shell the way a browser shows them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { EMPTY_LAYOUT, openBeside, openThread } from "../../src/web/packages/panes/layout.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

// A thread whose one command waits for the owner to allow network.
function asking(store: Store, thread: string) {
  const command = `curl -sI https://example.com/${thread}`;
  const call = { type: "tool_use", id: `call-${thread}`, name: "run_command", input: { command, network: true } };
  const events = [
    event(thread, "thread.created", { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" }),
    event(thread, "msg.user", { text: "fetch it", clientId: "c1" }),
    event(thread, "execution.started", { executionId: `x-${thread}` }),
    event(thread, "msg.assistant", { executionId: `x-${thread}`, model: "m", content: [call], stopReason: "tool_use", usage }),
    event(thread, "tool.started", { executionId: `x-${thread}`, callId: call.id, name: "run_command", input: call.input, title: `run ${command}`, kind: "execute" }),
    event(thread, "perm.asked", {
      executionId: `x-${thread}`, callId: call.id, askId: `ask-${thread}`, tool: "run_command",
      reason: "The command asks for network access.", summary: command, asks: [command, "network"],
    }),
  ];
  for (const each of events) store.apply({ type: "event", event: each });
}

const posted: { url: string; body: unknown }[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  posted.length = 0;
  const layout = JSON.stringify(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"));
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => layout, setItem() {} };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.body) posted.push({ url, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

// Clicks the nth button reading `text`, through the handler React gave it.
function click(root: any, text: string, nth = 0) {
  const found: any[] = [];
  const walk = (node: any) => {
    if (node.tagName === "button" && node.textContent === text) found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  const props = Object.keys(found[nth]).find((key) => key.startsWith("__reactProps"))!;
  return found[nth][props].onClick({ preventDefault() {} });
}

const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}

async function mounted(store: Store, check: (container: any) => Promise<void>) {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

test("an ask shows its command, why it asks, and three answers", () => {
  const store = createStore();
  asking(store, "t1");
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("curl -sI https://example.com/t1");
  expect(html).toContain("The command asks for network access.");
  expect(html).toContain("<button>Allow for this command</button>");
  expect(html).toContain("<button>Always allow network in this chat</button>");
  expect(html).toContain("<button>Deny</button>");
});

// A browser call opening a web page asks for the chat's network too, and its
// "Always" opens the network to every command, so the card must say so.
test("a browser network card says Always allows network in the chat", () => {
  const store = createStore();
  const call = { type: "tool_use", id: "call-b", name: "browser_navigate", input: { url: "https://docs.example.com/" } };
  const events = [
    event("t1", "thread.created", { title: "B", model: "m", effort: "medium", system: "s" }),
    event("t1", "msg.user", { text: "look", clientId: "c1" }),
    event("t1", "execution.started", { executionId: "x-b" }),
    event("t1", "msg.assistant", { executionId: "x-b", model: "m", content: [call], stopReason: "tool_use", usage }),
    event("t1", "tool.started", { executionId: "x-b", callId: call.id, name: "browser_navigate", input: call.input, title: "open", kind: "fetch" }),
    event("t1", "perm.asked", {
      executionId: "x-b", callId: call.id, askId: "ask-b", tool: "browser_navigate",
      reason: "Opening a web page needs the network.", summary: "https://docs.example.com", asks: ["network"],
    }),
  ];
  for (const each of events) store.apply({ type: "event", event: each });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("<button>Always allow network in this chat</button>");
  expect(html).not.toContain("<button>Always for this thread</button>");
  // BR10b: the card says what Allow and Always give the browser, and what a page can reach.
  expect(html).toContain("<button>Allow for this browser</button>");
  expect(html).toContain("It keeps the network until it closes");
  expect(html).toContain("the next page it opens asks again");
  expect(html).toContain("Always turns on the network for this chat&#x27;s commands and its browser.");
  expect(html).toContain("a page can reach devices on your own network, as a command can");
});

test("a command's network card says Always opens the network to the browser too", () => {
  const store = createStore();
  asking(store, "t1");
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Always turns on the network for this chat&#x27;s commands and its browser.");
  expect(html).not.toContain("Allow restarts the browser");
});

test("a browser network card with no Always doesn't speak of one, and an answered card drops the note", () => {
  const store = createStore();
  const data = {
    executionId: "x-t1", callId: "call-t1", askId: "ask-t1", tool: "browser_navigate",
    reason: "The browser needs the network to open this page.", summary: "https://example.com", asks: ["network"], once: true,
  };
  store.apply({ type: "event", event: event("t1", "thread.created", { title: "Title t1", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("t1", "perm.asked", data) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Allow restarts the browser with the network");
  expect(html).not.toContain("Always");
  store.apply({ type: "event", event: event("t1", "perm.answered", { askId: "ask-t1", decision: "allow_once" }) });
  expect(renderToStaticMarkup(<App store={store} />)).not.toContain("Allow restarts the browser");
});

// The model picks the paths, so a file named "network" must not turn the
// card into a network grant: Allow sends the files to the page's site.
test("an upload of two files, one named network, keeps 'Allow once' and no network note", () => {
  const store = createStore();
  const data = {
    executionId: "x-t1", callId: "call-t1", askId: "ask-t1", tool: "browser_upload",
    reason: "No rule allows browser_upload here.", summary: "network\nnotes.md", asks: ["network", "notes.md"], once: true,
  };
  store.apply({ type: "event", event: event("t1", "thread.created", { title: "Title t1", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("t1", "perm.asked", data) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("<button>Allow once</button>");
  expect(html).not.toContain("Allow for this browser");
  expect(html).not.toContain("Allow restarts the browser");
});

test("each answer posts its decision for that ask, and each pane's card answers its own thread", async () => {
  const store = createStore();
  asking(store, "t1");
  asking(store, "t2");
  await mounted(store, async (container) => {
    await act(async () => click(container, "Deny", 0));
    await act(async () => click(container, "Always allow network in this chat", 1));
  });
  expect(posted).toEqual([
    { url: "/api/threads/t1/permissions/ask-t1", body: { decision: "deny" } },
    { url: "/api/threads/t2/permissions/ask-t2", body: { decision: "allow_always" } },
  ]);
});

test("an ask another chat's message caused shows one card, the peers one, with no Always", () => {
  const store = createStore();
  const peer = { sender: "t2", title: "Planner", workspace: "/w", trusted: false };
  const data = { executionId: "x-t1", callId: "call-t1", askId: "ask-peer", tool: "run_command", reason: "", summary: "curl x", asks: [], peer, once: true };
  store.apply({ type: "event", event: event("t1", "thread.created", { title: "Title t1", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("t1", "perm.asked", data) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Caused by a message from chat Planner");
  expect(html.split(">Deny</button>").length).toBe(2);
  expect(html).not.toContain("Always");
});

test("once answered the card greys out and says what the owner chose", () => {
  const store = createStore();
  asking(store, "t1");
  store.apply({ type: "event", event: event("t1", "perm.answered", { askId: "ask-t1", decision: "deny" }) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain('class="msg approval closed"');
  expect(html).toContain('<button disabled="">Deny</button>');
  expect(html).toContain("Denied");
});

test("a call that ended without an answer closes its card too", () => {
  const store = createStore();
  asking(store, "t1");
  const ended = { executionId: "x-t1", callId: "call-t1", status: "aborted", output: "Stopped", ms: 0 };
  store.apply({ type: "event", event: event("t1", "tool.ended", ended) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain('<button disabled="">Allow for this command</button>');
  expect(html).toContain("Its call ended before an answer");
});

// Audit B-20: "always" on a network ask allows network for every later command.
test("an ask without network keeps 'Always for this thread'", () => {
  const store = createStore();
  const data = { executionId: "x-t1", callId: "call-t1", askId: "ask-t1", tool: "write_file", reason: "No rule allows write_file here.", summary: "a.txt", asks: ["a.txt"] };
  store.apply({ type: "event", event: event("t1", "thread.created", { title: "Title t1", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("t1", "perm.asked", data) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("<button>Always for this thread</button>");
  expect(html).not.toContain("Always allow network");
});

// "Always" here adds {write_file, match: "network"}, which grants no network.
test("a write to a file named 'network' keeps 'Always for this thread'", () => {
  const store = createStore();
  const data = { executionId: "x-t1", callId: "call-t1", askId: "ask-t1", tool: "write_file", reason: "A rule asks.", summary: "network", asks: ["network"] };
  store.apply({ type: "event", event: event("t1", "thread.created", { title: "Title t1", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("t1", "perm.asked", data) });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("<button>Always for this thread</button>");
  expect(html).not.toContain("Always allow network");
});

test("the chat shows a badge while an 'always' network rule holds, and only that chat", () => {
  const store = createStore();
  asking(store, "t1");
  asking(store, "t2");
  const badge = "Network is allowed for every command and the browser in this chat";
  expect(renderToStaticMarkup(<App store={store} />)).not.toContain(badge);
  const command = { tool: "run_command", match: "curl -sI https://example.com/t1", effect: "allow" };
  store.apply({ type: "event", event: event("t1", "perm.rule", { rule: command }) });
  expect(renderToStaticMarkup(<App store={store} />)).not.toContain(badge);
  store.apply({ type: "event", event: event("t1", "perm.rule", { rule: { tool: "run_command", match: "network", effect: "allow" } }) });
  expect(renderToStaticMarkup(<App store={store} />).split(badge).length).toBe(2);
  store.apply({ type: "event", event: event("t1", "thread.workspace_changed", { workspace: "/b", previous: "/a", by: "owner" }) });
  expect(renderToStaticMarkup(<App store={store} />)).not.toContain(badge);
});

// Audit B-22: a once-only card, such as the change_workspace card, starts on Deny.
test("a once-only card puts the focus on Deny, and an ordinary card doesn't", async () => {
  const store = createStore();
  asking(store, "t1");
  asking(store, "t2");
  addMoveCard(store, "t2");
  await mounted(store, async (container) => {
    const denies: any[] = [];
    const collect = (node: any) => {
      if (node.tagName === "button" && node.textContent === "Deny") denies.push(node);
      node.childNodes?.forEach(collect);
    };
    collect(container);
    expect(denies.length).toBe(3);
    expect(document.activeElement).toBe(denies[2]);
  });
});

test("an answered once-only card doesn't take the focus", async () => {
  const store = createStore();
  asking(store, "t1");
  addMoveCard(store, "t1");
  store.apply({ type: "event", event: event("t1", "perm.answered", { askId: "move-ask-t1", decision: "deny" }) });
  await mounted(store, async () => {
    expect(active()).not.toBe("Deny");
  });
});

function addMoveCard(store: Store, thread: string) {
  const move = { executionId: `x-${thread}`, callId: `move-${thread}`, askId: `move-ask-${thread}`, tool: "change_workspace", reason: "r", summary: "from /a\nto /b", asks: [], once: true };
  store.apply({ type: "event", event: event(thread, "perm.asked", move) });
}

const active = () => (document.activeElement as any)?.textContent;

// UAT1M-3: the message box takes the caret when a chat opens, after the card is drawn.
test("a chat opened after its once-only card arrived starts on Deny, not in the message box", async () => {
  const store = createStore();
  asking(store, "t1");
  addMoveCard(store, "t1");
  await mounted(store, async () => {
    expect(active()).toBe("Deny");
  });
});

test("a once-only card arriving while the message box is empty takes the caret", async () => {
  const store = createStore();
  asking(store, "t1");
  store.apply({ type: "synced", cursor: 0 });
  await mounted(store, async (container) => {
    find(container, (node) => node.tagName === "textarea").focus();
    await act(async () => addMoveCard(store, "t1"));
    expect(active()).toBe("Deny");
  });
});

test("a once-only card arriving while the owner types leaves the caret in the message box", async () => {
  const store = createStore();
  asking(store, "t1");
  store.apply({ type: "synced", cursor: 0 });
  await mounted(store, async (container) => {
    const box = find(container, (node) => node.tagName === "textarea");
    await act(async () => propsOf(box).onChange({ target: { value: "half a sentence" } }));
    box.value = "half a sentence";
    box.focus();
    await act(async () => addMoveCard(store, "t1"));
    expect(document.activeElement).toBe(box);
  });
});

test("an agent chat's ask says where to let the agent stop asking; a model chat's doesn't", () => {
  const store = createStore();
  const events = [
    event("t1", "thread.created", { title: "On Kiro", model: "kiro", effort: "medium", system: "", provider: "kiro", tools: [] }),
    event("t1", "execution.started", { executionId: "x1" }),
    event("t1", "tool.started", { executionId: "x1", callId: "k1", name: "kiro:shell", input: {}, title: "Run it", kind: "other" }),
    event("t1", "perm.asked", { executionId: "x1", callId: "k1", askId: "ask-k1", tool: "kiro:shell", reason: "Kiro asks before this.", summary: "Run it", asks: [], once: true }),
  ];
  for (const each of events) store.apply({ type: "event", event: each });
  asking(store, "t2");
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain('turn on &quot;Kiro runs its tools without asking&quot; in <a href="#settings/agents">Settings, Agents</a>');
  expect(html.match(/runs its tools without asking/g)).toHaveLength(1);
});
