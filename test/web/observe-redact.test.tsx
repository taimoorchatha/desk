// The redaction card's extra line (docs/spec/observational-memory.md,
// decision 8): notes and condensed text that may quote the message, and
// redacting them too on the owner's Yes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown, thread = "t1"): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const text = (value: string) => [{ type: "text", text: value, citations: null }];

function chat(observed: boolean, condensed: string[] = []) {
  const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
  const question = event("msg.user", { text: "my key is sk-test-123", clientId: "c1" });
  const events = [
    created,
    question,
    event("msg.assistant", { executionId: "x1", model: "m", content: text("Noted."), stopReason: "end_turn", usage }),
  ];
  if (observed) events.push(event("om.observed", { from: null, through: question.id, model: "m", content: text("- (14:03) [high] Key sk-test-123."), usage, tokens: 10 }));
  for (const id of condensed) events.push({ ...event("context.compacted", { how: "desk", by: "auto", through: question.id, model: "m", content: text("notes"), stopReason: "end_turn", usage, tokens: { before: 10, after: 1 } }), id });
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return { store, question };
}

const requests: { url: string; method: string; body?: unknown }[] = [];
let quoting: unknown[] = [];
let refuseRedactOf: string | null = null;
const realFetch = globalThis.fetch;
beforeEach(() => {
  requests.length = 0;
  quoting = [];
  refuseRedactOf = null;
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method: init?.method ?? "GET", body });
    if (url.includes("/observations?event=")) return Response.json({ quoting });
    if (body?.eventId && body.eventId === refuseRedactOf) return new Response("Stop the reply before redacting", { status: 409 });
    return Response.json({ ok: true }, { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

function propsOf(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!]);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

const button = (words: string) => (node: any) => node.tagName === "button" && node.textContent === words;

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

const openCard = async (container: any) => {
  await act(async () => propsOf(container, button("Redact"))[0].onClick());
  // Let the card's question to desk come back.
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
};

test("the card names the notes and the condensed text that may quote the message", async () => {
  const { store, question } = chat(true);
  quoting = [
    { id: "p1", thread: "t1", type: "om.observed" },
    { id: "p2", thread: "t1", type: "om.observed" },
    { id: "c1", thread: "t1", type: "context.compacted" },
    { id: "c2", thread: "t1", type: "context.compacted" },
  ];
  let said = "";
  await mounted(store, async (container) => {
    await openCard(container);
    said = container.textContent;
  });

  expect(requests.some((each) => each.url === `/api/threads/t1/observations?event=${question.id}`)).toBe(true);
  expect(said).toContain("2 observations and 2 condensed texts may quote this. Redact them too?");
});

test("Yes redacts each where it is stored, and the message is still redacted only by its own button", async () => {
  const { store } = chat(true);
  quoting = [
    { id: "p1", thread: "parent", type: "om.observed" },
    { id: "r1", thread: "t1", type: "om.reflected" },
  ];
  let said = "";
  await mounted(store, async (container) => {
    await openCard(container);
    await act(async () => propsOf(container, button("Redact them too"))[0].onClick());
    said = container.textContent;
  });

  const posts = requests.filter((each) => each.method === "POST");
  expect(posts.map((each) => [each.url, each.body])).toEqual([
    ["/api/threads/parent/redact", { eventId: "p1", reason: "It may quote a redacted message." }],
    ["/api/threads/t1/redact", { eventId: "r1", reason: "It may quote a redacted message." }],
  ]);
  expect(said).toContain("Redacted those too.");
});

// An older condense point that doesn't cover the message takes over after
// Yes, so the chat doesn't go back to sending its full history.
test("the done line says the chat sends its full history only when no condensed text is left in force", async () => {
  const saidAfterYes = async (condensed: string[]) => {
    const { store } = chat(true, condensed);
    let said = "";
    await mounted(store, async (container) => {
      await openCard(container);
      await act(async () => propsOf(container, button("Redact it too"))[0].onClick());
      said = container.textContent;
    });
    return said;
  };
  quoting = [{ id: "c-new", thread: "t1", type: "context.compacted" }];

  const lastOne = await saidAfterYes(["c-new"]);
  const olderLeft = await saidAfterYes(["c-old", "c-new"]);

  expect(lastOne).toContain("Redacted those too. The chat sends its full history until it condenses again.");
  expect(olderLeft).toContain("Redacted those too.");
  expect(olderLeft).not.toContain("full history");
});

test("after a refusal, Yes again asks only for what is left", async () => {
  const { store } = chat(true);
  quoting = [
    { id: "p1", thread: "t1", type: "om.observed" },
    { id: "p2", thread: "t1", type: "om.observed" },
  ];
  refuseRedactOf = "p2";
  let said = "";
  await mounted(store, async (container) => {
    await openCard(container);
    await act(async () => propsOf(container, button("Redact them too"))[0].onClick());
    said = container.textContent;
    refuseRedactOf = null;
    await act(async () => propsOf(container, button("Redact it too"))[0].onClick());
  });

  expect(said).toContain("Stop the reply before redacting");
  const posted = requests.filter((each) => each.method === "POST").map((each) => (each.body as { eventId: string }).eventId);
  expect(posted).toEqual(["p1", "p2", "p2"]);
});

// Another branch holding the message may have notes this tab doesn't.
test("a tab with no notes of its own still asks desk, and the card shows what other branches hold", async () => {
  const { store, question } = chat(false);
  quoting = [{ id: "p1", thread: "parent", type: "om.observed" }];
  let said = "";
  await mounted(store, async (container) => {
    await openCard(container);
    said = container.textContent;
  });

  expect(requests.some((each) => each.url === `/api/threads/t1/observations?event=${question.id}`)).toBe(true);
  expect(said).toContain("1 observation may quote this. Redact it too?");
});

test("with nothing quoting the message, the card has no extra line", async () => {
  const { store } = chat(false);
  let said = "";
  await mounted(store, async (container) => {
    await openCard(container);
    said = container.textContent;
  });

  expect(said).not.toContain("may quote this");
});
