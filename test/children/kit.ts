// A log, folders and a fake reply loop, which only records starts and stops.
import { afterAll, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchView } from "../../src/branches/view.ts";
import { createBus } from "../../src/bus.ts";
import type { ChildrenDeps } from "../../src/children/create.ts";
import { config } from "../../src/config.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS, type Limits } from "../../src/permissions/limits.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { AppendInput, Llm, ModelInfo, ToolCtx } from "../../src/types.ts";

// The folders sit in tmpdir(), where the model may never send a chat, so the
// shared folders are none. HOME and DESK_HOME are temp folders too.
export function tempFolders() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "children-")));
  const saved = { home: process.env.HOME, deskHome: config.home };
  const noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);
  process.env.HOME = join(base, "home");
  config.home = join(base, "desk-home");
  for (const name of ["home", "desk-home", "ws/sub", "elsewhere"]) mkdirSync(join(base, name), { recursive: true });
  afterAll(() => {
    noShared.mockRestore();
    process.env.HOME = saved.home;
    config.home = saved.deskHome;
    rmSync(base, { recursive: true, force: true });
  });
  return { ws: join(base, "ws"), sub: join(base, "ws/sub"), elsewhere: join(base, "elsewhere") };
}

export function childDesk() {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const [clock, bus] = [createClock(), createBus()];
  const running = new Set<string>(); // what isRunning says
  const started: string[] = [];
  const stopped: string[] = [];
  const holds = new Map<string, { released: Promise<void>; release: () => void }>(); // what reply.ts's hold takes
  const limits: Limits = { ...DEFAULT_LIMITS, children: { ...DEFAULT_LIMITS.children } };
  const listed: ModelInfo[] = [{ id: "fake", name: "Fake", contextWindow: 1000, efforts: ["low", "high"] }, { id: "gpt", name: "GPT", provider: "chatgpt", contextWindow: 1000, efforts: [] }];
  const backgroundRefusal = (provider: string) => (provider === "chatgpt" ? "off" : null);
  const llm = { listModels: async () => listed, stream: () => Promise.reject(new Error("no model here")), backgroundRefusal } as Llm;
  function append(...inputs: AppendInput[]) {
    const events = db.transaction(() => inputs.map((input) => appendEvent(db, "node-a", clock, input))).immediate();
    for (const event of events) bus.publish({ type: "event", event });
  }
  const replies = {
    start: (thread: string) => void (started.push(thread), running.add(thread)),
    stop: async (thread: string) => (stopped.push(thread), running.delete(thread)),
    isRunning: (thread: string) => running.has(thread),
    untilReleased: async (thread: string) => await holds.get(thread)?.released,
  };
  function hold(thread: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    holds.set(thread, { released, release });
    return () => (holds.delete(thread), release());
  }
  const deps: ChildrenDeps = { db, bus, llm, append, viewOf: (thread) => branchView((id) => threadEvents(db, id), thread), limits: () => limits, replies };

  // A chat with an execution running, as when its model calls a tool.
  function chat(id: string, workspace: string, extra: object = {}) {
    const data = { title: id, model: "m", effort: "medium", system: `sys-${id}`, workspace, tools: toApiTools(builtinTools), ...extra };
    append({ thread: id, type: "thread.created", data }, { thread: id, type: "execution.started", data: { executionId: `e-${id}` } });
  }
  function ctx(thread: string, workspace: string, extra: Partial<ToolCtx> = {}): ToolCtx {
    return { thread, workspace, signal: new AbortController().signal, seen: new Map(), call: "call-1", ask: async () => true, ...extra };
  }
  const events = (id: string, type: string): any[] => threadEvents(db, id).filter((event) => event.type === type).map((event) => event.data);
  return { db, deps, append, running, started, stopped, limits, chat, ctx, events, hold };
}
