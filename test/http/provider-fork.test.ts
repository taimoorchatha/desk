// A chat's provider follows every fork of it: createdFor is the one place a
// branch, a side question and a rewind fork get their thread.created.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { startDesk } from "./server.ts";

const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-fork-home-")));
  config.home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

let desk: ReturnType<typeof startDesk>;
let reply: StoredEvent;
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const add = (thread: string, type: string, data: unknown, parent?: string) => appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data, parent });
const createdOf = (thread: string) => threadEvents(desk.db, thread).find((event) => event.type === "thread.created")!.data as EventData["thread.created"];

function chatOn(provider: string | undefined) {
  const workspace = desk.deps.defaults.workspace;
  add("main", "thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace, ...(provider ? { provider } : {}) });
  const first = add("main", "msg.user", { text: "first", clientId: "u1" });
  add("main", "execution.started", { executionId: "e1" });
  const content = [{ type: "message", content: [{ type: "output_text", text: "one" }] }];
  reply = add("main", "msg.assistant", { executionId: "e1", provider, model: "m", content, stopReason: "end_turn", usage }, first.id);
  add("main", "execution.ended", { executionId: "e1", outcome: "done" });
}

beforeEach(() => {
  desk = startDesk();
});
afterEach(() => desk.stop());

test("a branch and a side question stay on their chat's provider", async () => {
  chatOn("ollama");
  const branch = await (await desk.api("/api/threads/main/branch", { at: reply.id, how: "after", clientId: "b1" })).json();
  const side = await (await desk.api("/api/threads/main/btw", { text: "why?", clientId: "q1" })).json();

  expect(createdOf(branch.thread).provider).toBe("ollama");
  expect(createdOf(side.thread).provider).toBe("ollama");
});

test("a fork of an Anthropic chat gets no provider field", async () => {
  chatOn(undefined);
  const branch = await (await desk.api("/api/threads/main/branch", { at: reply.id, how: "after", clientId: "b1" })).json();

  expect("provider" in createdOf(branch.thread)).toBe(false);
});
