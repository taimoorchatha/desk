// isolation.md's browser budget as counts, not times: three panes, two
// streaming 1,000 deltas each while the first also gets 200 tool events on a
// 1,000-event thread, and the third idle.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { marked } from "marked";
import { Profiler, act } from "react";
import { App } from "../../src/web/app.tsx";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { chatView } from "../../src/web/packages/chat-view/index.ts";
import { EMPTY_LAYOUT, openBeside, openThread } from "../../src/web/packages/panes/layout.ts";
import { peers } from "../../src/web/packages/peers/package.ts";
import { definePackage, register, unregister, type ChatPanelProps, type MessageRendererProps } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}
const apply = (store: Store, thread: string, type: string, data: unknown) => store.apply({ type: "event", event: event(thread, type, data) });

// `pairs` finished questions and answers, four events each, then a reply that is streaming if `running`.
function thread(store: Store, id: string, pairs: number, running: boolean) {
  apply(store, id, "thread.created", { title: id, model: "m", effort: "medium", system: "s" });
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  for (let i = 0; i < pairs; i++) {
    apply(store, id, "msg.user", { text: `Question ${i}`, clientId: `${id}c${i}` });
    apply(store, id, "execution.started", { executionId: `${id}x${i}` });
    const content = [{ type: "text", text: `**Answer** ${i}` }];
    apply(store, id, "msg.assistant", { executionId: `${id}x${i}`, model: "m", content, stopReason: "end_turn", usage });
    apply(store, id, "execution.ended", { executionId: `${id}x${i}`, outcome: "done" });
  }
  if (running) apply(store, id, "execution.started", { executionId: `${id}live` });
}

// Each pane's commits, from a Profiler around the real chat, and the rows each
// thread rendered, by event id. Every event type in these threads has a
// counting renderer beside its own, so each row that renders is recorded.
const commits = new Map<string, number>();
const rendered = new Map<string, Set<string>>();
const count = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
const rowsOf = (thread: string) => rendered.get(thread)?.size ?? 0;
function ProfiledChat(props: ChatPanelProps) {
  return (
    <Profiler id={props.thread} onRender={(id) => count(commits, id)}>
      <Chat {...props} />
    </Profiler>
  );
}
function CountedRow({ event }: MessageRendererProps) {
  rendered.set(event.thread, (rendered.get(event.thread) ?? new Set()).add(event.id));
  return null;
}
const types = ["msg.user", "msg.assistant", "execution.started", "execution.ended", "tool.started", "tool.ended"];
const counting = definePackage({
  id: "test-isolation",
  slots: { panel: { kind: "chat", render: ProfiledChat }, "message.renderer": types.map((type) => ({ type, render: CountedRow })) },
});

beforeAll(() => {
  unregister(chatView.id);
  register(counting);
});
afterAll(() => {
  unregister(counting.id);
  register(chatView);
});

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
// Frames queue until the test runs them, as the browser would once per screen refresh.
const frames: (() => void)[] = [];
beforeEach(() => {
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  for (const name of ["localStorage", "matchMedia", "requestAnimationFrame"]) delete (globalThis as any)[name];
  globalThis.fetch = realFetch;
});

// Three panes, t1 to t3, and what they did while t1 and t2 streamed for 20
// frames. A frame brings each streaming thread 50 deltas, a paragraph per 10,
// and t1 10 tool events.
async function streamBesideIdle() {
  commits.clear();
  rendered.clear();
  const store = createStore();
  thread(store, "t1", 250, true);
  thread(store, "t2", 20, true);
  thread(store, "t3", 5, false);
  store.apply({ type: "synced", cursor });
  saved.set("desk.panes", JSON.stringify(openBeside(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"), "t3")));
  async function frame(n: number) {
    for (let i = 0; i < 50; i++) {
      const delta = i % 10 === 9 ? `word${n}.\n\n` : `word${n} `;
      for (const id of ["t1", "t2"]) store.apply({ type: "live.text", thread: id, executionId: `${id}live`, delta });
    }
    for (let i = 0; i < 5; i++) {
      const callId = `call${n}.${i}`;
      apply(store, "t1", "tool.started", { executionId: "t1live", callId, name: "run_command", input: {}, title: "true", kind: "execute" });
      apply(store, "t1", "tool.ended", { executionId: "t1live", callId, status: "completed", output: "", ms: 1 });
    }
    await act(async () => frames.splice(0).forEach((fn) => fn()));
  }

  const dom = installDom();
  const lexer = spyOn(marked, "lexer");
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    const rowsAtLoad = rowsOf("t1");
    commits.clear();
    rendered.clear();
    lexer.mockClear();
    const heard = new Map<string, number>();
    for (const key of ["live:t1", "live:t2", "thread:t1"]) store.subscribe(key, () => count(heard, key));
    (globalThis as any).requestAnimationFrame = (fn: () => void) => frames.push(fn);
    for (let n = 0; n < 19; n++) await frame(n);
    const historyRows = rowsOf("t2");
    // Each tool event re-renders t1's rows, so the last frame shows which are on screen.
    rendered.clear();
    await frame(19);
    await act(async () => root.unmount());
    const longestLexed = Math.max(...lexer.mock.calls.map(([text]) => text.length));
    const replyLength = store.get().live.get("t2")!.text.length;
    return { rowsAtLoad, rowsAtEnd: rowsOf("t1"), historyRows, idleCommits: commits.get("t3") ?? 0, heard: Object.fromEntries(heard), longestLexed, replyLength };
  } finally {
    lexer.mockRestore();
    dom.uninstall();
  }
}

test("streaming panes: no history row renders, one notice per frame, the reply lexes its tail, 200 rows", async () => {
  const result = await streamBesideIdle();
  expect(result.historyRows).toBe(0);
  expect(result.heard).toEqual({ "live:t1": 20, "live:t2": 20, "thread:t1": 20 });
  expect(result.rowsAtLoad).toBe(200);
  expect(result.rowsAtEnd).toBe(200);
  // A paragraph is at most 72 characters and a frame's deltas 360: each frame
  // lexes the last two paragraphs and its own, never the whole reply.
  expect(result.replyLength).toBe(6700);
  expect(result.longestLexed).toBeLessThanOrEqual(2 * 72 + 360);
});

test("without the peers package, the idle pane renders 0 times while the others stream", async () => {
  unregister(peers.id);
  try {
    const result = await streamBesideIdle();
    expect(result.idleCommits).toBe(0);
  } finally {
    register(peers);
  }
});

// Fails on main, at 20 renders, one per frame: the peers package's ChainStop
// (composer.action) and ClaimMarks (chat.header) each call useThreads, so
// every event in any thread re-renders every pane. When this starts passing,
// drop ".failing".
test.failing("the idle pane renders 0 times while the others stream", async () => {
  const result = await streamBesideIdle();
  expect(result.idleCommits).toBe(0);
});
