// A desk in process for one task: a temp database, desk's own reply loop and
// checkpoints, the built-in tools pinned as postThread pins them, and every
// call allowed. The src folder is a parameter, so `--src` runs another
// commit's desk on the same task.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Llm, ServerFrame } from "../../src/types.ts";

const allowAll = () => [{ tool: "*", effect: "allow" as const }];

// tools: the names to pin, in a variant that offers fewer than all of them.
export type DeskOptions = { llm: Llm; root: string; src?: string; model?: string; tools?: string[] };

export async function openDesk(opts: DeskOptions) {
  const src = opts.src ?? join(import.meta.dir, "../../src");
  const load = (path: string) => import(join(src, path));
  const { createBus } = (await load("bus.ts")) as typeof import("../../src/bus.ts");
  const git = (await load("checkpoints/git.ts")) as typeof import("../../src/checkpoints/git.ts");
  const { config } = (await load("config.ts")) as typeof import("../../src/config.ts");
  const { createReplies } = (await load("loop/reply.ts")) as typeof import("../../src/loop/reply.ts");
  const { createClock } = (await load("node/clock.ts")) as typeof import("../../src/node/clock.ts");
  const { migrate, openDb } = (await load("store/db.ts")) as typeof import("../../src/store/db.ts");
  const { appendEvent, coreMigrations, threadEvents } = (await load("store/events.ts")) as typeof import("../../src/store/events.ts");
  const { builtinTools, toApiTools } = (await load("tools/registry.ts")) as typeof import("../../src/tools/registry.ts");

  const storeRoot = join(opts.root, "checkpoints");
  mkdirSync(storeRoot, { recursive: true });
  const db = openDb(join(opts.root, "desk.db"));
  migrate(db, coreMigrations);
  const clock = createClock();
  const bus = createBus();
  const replies = createReplies({
    db, node: "bench", clock, llm: opts.llm, bus, maxTokens: 64000, ownerRules: allowAll,
    checkpoint: (folder) => git.snapshot(folder, { storeRoot }),
    changedSince: (folder, commit) => git.changedSince(folder, commit, { storeRoot }),
  });

  function append(thread: string, type: string, data: unknown) {
    bus.publish({ type: "event", event: appendEvent(db, "bench", clock, { thread, type, data }) });
  }

  function newThread(workspace: string): string {
    const thread = Bun.randomUUIDv7();
    const tools = opts.tools ? builtinTools.filter((tool) => opts.tools!.includes(tool.name)) : builtinTools;
    const data = { title: "bench", model: opts.model ?? "fake", effort: "medium", system: config.defaults.system, workspace, tools: toApiTools(tools) };
    append(thread, "thread.created", data);
    return thread;
  }

  // Answers once the reply this message starts has ended.
  async function ask(thread: string, text: string): Promise<void> {
    const ended = Promise.withResolvers<void>();
    const isEnd = (frame: ServerFrame) => frame.type === "event" && frame.event.thread === thread && frame.event.type === "execution.ended";
    const off = bus.subscribe((frame) => isEnd(frame) && ended.resolve());
    append(thread, "msg.user", { text, clientId: Bun.randomUUIDv7() });
    replies.start(thread);
    await ended.promise;
    off();
  }

  async function stop() {
    await replies.drain(5000);
    db.close();
  }
  return { newThread, ask, events: (thread: string) => threadEvents(db, thread), stop };
}
