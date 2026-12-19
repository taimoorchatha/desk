// One thread the fake model writes through the real reply loop, with every
// kind of turn a branch must fork cleanly at: a steer mid-stream, a queued
// message, a multi-tool step with an ask, a stopped, a failed and a refused
// reply, a note, an effort and a model change, a message released from
// another chat, a redaction and a move, plus events a branch never inherits.
// Each request the model was sent is kept with the log as it stood then, so
// the log's last event is the last one that request read.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { branchView } from "../../src/branches/view.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { BranchPoint, EventData, LlmRequest, StoredEvent, ToolDef } from "../../src/types.ts";

export type Sent = { request: LlmRequest; log: StoredEvent[] };
export type Corpus = Awaited<ReturnType<typeof buildCorpus>>;
type Turn = () => FakeTurn;

export const MAX_TOKENS = 1000;
const NODE = "node-a";

function tool(name: string, parallel: boolean): ToolDef {
  const run = async () => ({ output: `${name} ran` });
  return { name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel, title: () => name, run };
}
const tools = [tool("look", true), tool("change", false)];

export async function buildCorpus() {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const bus = createBus();
  const clock = createClock();
  const folder = () => realpathSync(mkdtempSync(join(tmpdir(), "desk-corpus-")));
  const workspace = folder();
  const sent: Sent[] = [];
  const turns: Turn[] = [];
  const llm = createFakeLlm((req) => {
    sent.push({ request: structuredClone(req), log: threadEvents(db, "t1") });
    return turns.shift()!();
  });
  // "change" asks the owner, who allows it always; anything else runs.
  const ownerRules = () => [{ tool: "*", effect: "allow" as const }, { tool: "change", effect: "ask" as const }];
  const checkpoint = async () => "commit-1";
  const replies = createReplies({ db, node: NODE, clock, llm, bus, maxTokens: MAX_TOKENS, tools, ownerRules, checkpoint, limits: () => DEFAULT_LIMITS });
  bus.subscribe((frame) => {
    if (frame.type !== "event" || frame.event.type !== "perm.asked") return;
    const { askId } = frame.event.data as EventData["perm.asked"];
    setTimeout(() => replies.answer("t1", askId, "allow_always"), 0);
  });

  // As the routes write: commit, then publish.
  function write(type: string, data: unknown): StoredEvent {
    const event = appendEvent(db, NODE, clock, { thread: "t1", type, data });
    bus.publish({ type: "event", event });
    return event;
  }
  async function idle() {
    while (replies.isRunning("t1")) await Bun.sleep(1);
  }
  async function say(text: string, ...next: Turn[]): Promise<StoredEvent> {
    turns.push(...next);
    const message = write("msg.user", { text, clientId: text });
    replies.start("t1");
    await idle();
    return message;
  }

  write("thread.created", { title: "T", model: "claude-opus-5-5", effort: "high", system: "Be brief.", workspace, tools: toApiTools(tools) });
  const calls = [{ name: "look", input: {} }, { name: "look", input: {} }, { name: "change", input: {} }];
  const steerWhileStreaming = () => {
    write("msg.user", { text: "also this", clientId: "steer" });
    return { text: "On it.", thinking: "plan", toolCalls: calls };
  };
  const first = await say("list and change things", steerWhileStreaming, () => ({ text: "Done.", thinking: "check" }));
  write("thread.effort_changed", { effort: "low" });
  const queueWhileStreaming = () => {
    write("msg.user", { text: "queued", clientId: "queued", delivery: "queue" });
    return { text: "Answer to next." };
  };
  await say("next", queueWhileStreaming, () => ({ text: "Answer to queued." }));
  write("msg.system", { text: "The owner rewound workspace files." });
  const stopWhileStreaming = () => {
    void replies.stop("t1");
    return { text: "never sent", delayMs: 20 };
  };
  await say("stop this", stopWhileStreaming);
  await say("this fails", () => {
    throw new Error("the model broke");
  });
  await say("refuse this", () => ({ text: "No.", stopReason: "refusal" }));
  write("thread.model_changed", { model: "claude-sonnet-5-5" });
  turns.push(() => ({ text: "Got it." }));
  const sender = { title: "Other", workspace, provider: "anthropic", trusted: false };
  write("peer.pending", { message: "m1", kind: "send", from: { thread: "t2" }, sender, text: "hello", origin: "o1", originThread: "t2", hops: 1 });
  replies.wake("t1");
  await idle();
  bus.publish({ type: "event", event: redact(db, NODE, clock, first, "a secret")[0]! });
  write("thread.workspace_changed", { workspace: folder(), previous: workspace, by: "owner" });
  write("thread.renamed", { title: "Renamed" });
  write("file.claimed", { path: "a.txt", thread: "t1", workspace });
  write("peers.muted", { on: false });
  write("package.thing", { note: "a package's own event" });
  await say("after all that", () => ({ text: "Fine." }));
  return { db, clock, sent, log: threadEvents(db, "t1") };
}

let branches = 0;
// A branch of t1, or of another branch, as the fork route writes it: the
// root's settings unchanged, and where it forked.
export function fork(c: Corpus, point: { from?: string; after: string | null; through: string }): string {
  const thread = `b${++branches}`;
  const root = c.log[0]!.data as object;
  const branch: BranchPoint = { chat: "t1", from: point.from ?? "t1", after: point.after, through: point.through, how: "after" };
  appendEvent(c.db, NODE, c.clock, { thread, type: "thread.created", data: { ...root, title: "Branch", branch } });
  return thread;
}

// t1's events as they stood when `parentLog` was read; a branch's own events now.
export function viewOf(c: Corpus, thread: string, parentLog = threadEvents(c.db, "t1")): StoredEvent[] {
  return branchView((id) => (id === "t1" ? parentLog : threadEvents(c.db, id)), thread);
}
