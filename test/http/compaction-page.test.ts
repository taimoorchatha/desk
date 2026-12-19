// The page's side of /compact against the real guard, routes and reply loop,
// on the fake model: what the compaction package sends must pass desk's
// checks, which the package's own tests answer with a fake fetch.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { createCompactionRoutes } from "../../src/http/compaction.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { Llm, LlmRequest } from "../../src/types.ts";
import { compactCommand, stopCompact } from "../../src/web/packages/compaction/commands.ts";
import { createStore } from "../../src/web/store.ts";
import { type Core, startDesk } from "./server.ts";

// Limits and permissions are read from desk's home: a temp one, never the owner's.
const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-compact-page-home-")));
  config.home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

const realFetch = globalThis.fetch;
let desk: ReturnType<typeof startDesk>;
let replies: ReturnType<typeof createReplies>;
// While set, the fake waits for it before writing a summary.
let summaryGate: PromiseWithResolvers<void> | undefined;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).sessionStorage;
  summaryGate?.resolve();
  summaryGate = undefined;
  desk.stop();
});

const texts = (req: LlmRequest) => req.messages.flatMap((message) => (message.content as { text?: string }[]).flatMap((block) => (block.text ? [block.text] : [])));
const isSummary = (req: LlmRequest) => texts(req).at(-1)?.startsWith("Write a summary") ?? false;
const ofType = (type: string) => threadEvents(desk.db, "t1").filter((event) => event.type === type);

async function until(check: () => boolean) {
  for (let i = 0; i < 2000 && !check(); i++) await Bun.sleep(2);
  if (!check()) throw new Error("timed out waiting");
}

function waitOrAbort(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")), { once: true });
    void gate.then(resolve);
  });
}

// Each reply says its request was 1,000 tokens per owner message so far.
function loopDesk() {
  const fake = createFakeLlm((req) => {
    if (isSummary(req)) return { text: "<summary>S</summary>" };
    const asked = req.messages.filter((message) => message.role === "user").length;
    return { text: "ok", usage: { input: 1000 * asked, output: 10, cacheRead: 0, cacheWrite: 0 } };
  });
  const llm: Llm = {
    ...fake,
    async stream(req, onEvent, signal) {
      if (isSummary(req) && summaryGate) await waitOrAbort(summaryGate.promise, signal);
      return fake.stream(req, onEvent, signal);
    },
  };
  desk = startDesk({
    replies: (core: Core) => (replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, limits: () => DEFAULT_LIMITS })),
    extraRoutes: (_guard, deps) => createCompactionRoutes(deps),
  });
  const created = { title: "T", model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace, tools: [] };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "thread.created", data: created });
}

async function say(text: string): Promise<void> {
  await desk.api("/api/threads/t1/messages", { text, clientId: text });
  await until(() => !replies.isRunning("t1"));
}

// The page's fetch, as a browser sends it: desk's origin, cookie and token.
function pageReachesDesk() {
  globalThis.fetch = ((path: string, init?: RequestInit) => {
    const headers = { ...desk.headers, ...Object.fromEntries(new Headers(init?.headers)) };
    return realFetch(`http://${desk.host}${path}`, { ...init, headers });
  }) as typeof fetch;
}

function compactionStarted(): Promise<void> {
  return new Promise((resolve) => desk.bus.subscribe((frame) => frame.type === "compaction.live" && frame.state === "running" && resolve()));
}

test("Stop on the live row passes the guard and stops the compaction", async () => {
  loopDesk();
  await say("one");
  summaryGate = Promise.withResolvers();
  const started = compactionStarted();
  const running = desk.api("/api/threads/t1/compact", { clientId: "k1" });
  await started;

  pageReachesDesk();
  await stopCompact("t1");

  expect(await (await running).json()).toEqual({ outcome: "stopped" });
  expect(ofType("context.compacted")).toHaveLength(0);
});

test("/compact pressed again after its answer was lost gets that answer, not a second compaction", async () => {
  loopDesk();
  for (const text of ["one", "two", "three", "four"]) await say(text);
  // The page's store holds what desk holds; no live frames reach it.
  const store = createStore();
  for (const event of threadEvents(desk.db, "t1")) store.apply({ type: "event", event });
  store.apply({ type: "synced", cursor: 1e9 });
  const stored = new Map<string, string>();
  (globalThis as any).sessionStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) };

  pageReachesDesk();
  const reachesDesk = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const res = await reachesDesk(path, init);
    sent.push(JSON.parse(String(init?.body)).clientId);
    if (sent.length === 1) throw new TypeError("network connection was lost");
    return res;
  }) as typeof fetch;
  expect(String(await compactCommand.run({ store, thread: "t1" }, "50%").catch((err) => err))).toBe("Can't reach desk. Is it running?");
  await compactCommand.run({ store, thread: "t1" }, "50%");

  expect(sent[1]).toBe(sent[0]!);
  expect(ofType("context.compacted")).toHaveLength(1);
  expect(stored.size).toBe(0);
});
