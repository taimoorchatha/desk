// Several chats on one reply loop, each with its own scripted fake model, for
// end-to-end tests of chats talking to chats. Each chat's system prompt is its
// id, which is how the fake model knows whose turn it is.
import { expect } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies, type ReplyDeps } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { LlmRequest, ToolDef } from "../../src/types.ts";

// A turn may depend on the request, such as reading the message desk just announced.
type Turn = FakeTurn | ((req: LlmRequest) => FakeTurn);

// The id in desk's "[desk] Chat … message <id>. …" line at the end of the request.
export function announced(req: LlmRequest): string {
  const blocks = req.messages.at(-1)!.content as { text?: string }[];
  const line = blocks.findLast((block) => block.text?.startsWith("[desk]"))!.text!;
  return line.match(/message (\S+)\./)![1]!;
}
export const readIt: Turn = (req) => ({ text: "", toolCalls: [{ name: "read_message", input: { message: announced(req) } }] });

// Request N's messages, but for a last user turn that may grow, are a byte prefix of N+1's.
export function expectEachExtendsTheLast(requests: LlmRequest[]) {
  for (let n = 1; n < requests.length; n++) {
    const before = JSON.stringify(requests[n - 1]!.messages);
    const after = JSON.stringify(requests[n]!.messages);
    expect(after.startsWith(before.slice(0, -3))).toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
  }
}

export const workspaceDir = () => realpathSync(mkdtempSync(join(tmpdir(), "desk-peers-")));

export function peerDesk(extra: Partial<ReplyDeps> = {}, tools: ToolDef[] = builtinTools) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const scripts = new Map<string, Turn[]>();
  const requests: { thread: string; req: LlmRequest }[] = [];
  const llm = createFakeLlm((req) => {
    requests.push({ thread: req.system, req: structuredClone(req) });
    // Past its script, a chat just says ok.
    const turn = scripts.get(req.system)?.shift() ?? { text: "ok" };
    return typeof turn === "function" ? turn(req) : turn;
  });
  const allowAll = () => [{ tool: "*", effect: "allow" as const }];
  const deps = { db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, ownerRules: allowAll, tools, limits: () => DEFAULT_LIMITS, ...extra };
  let replies = createReplies(deps);
  // A new reply loop on the same log, as after desk dies and starts again:
  // a new process has a new bus, so the old loop's listeners hear nothing.
  function restart() {
    replies = createReplies({ ...deps, bus: createBus() });
    replies.resume();
  }

  function chat(id: string, workspace: string, title = id.toUpperCase()) {
    const data = { title, model: "m", effort: "medium", system: id, workspace, tools: toApiTools(tools) };
    appendEvent(db, "node-a", clock, { thread: id, type: "thread.created", data });
  }
  function script(id: string, ...turns: Turn[]) {
    scripts.set(id, [...(scripts.get(id) ?? []), ...turns]);
  }
  function say(id: string, text: string, delivery?: "queue") {
    const data = delivery ? { text, clientId: text, delivery } : { text, clientId: text };
    appendEvent(db, "node-a", clock, { thread: id, type: "msg.user", data });
    replies.start(id);
  }
  const events = (id: string, type: string): any[] => threadEvents(db, id).filter((e) => e.type === type).map((e) => e.data);
  async function until(check: () => boolean) {
    for (let i = 0; i < 2000 && !check(); i++) await Bun.sleep(2);
    if (!check()) throw new Error("timed out waiting");
  }
  const allIdle = (...ids: string[]) => until(() => ids.every((id) => !replies.isRunning(id)));
  const requestsOf = (id: string) => requests.filter((request) => request.thread === id).map((request) => request.req);
  return { db, clock, replies: () => replies, restart, requestsOf, chat, script, say, events, until, allIdle };
}
