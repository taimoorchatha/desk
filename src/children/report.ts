// What comes back from a chat a model started (docs/spec/child-chats.md,
// decision 3): the report of its work since its latest task, waiting for it
// to go idle, and handing a chat that went idle with nobody waiting to triage.ts.
// The child may have read a hostile file, so its words reach the parent only
// as a tool result, and the note carries ids alone.
import type { Database } from "bun:sqlite";
import { replyText } from "../llm/content.ts";
import { cleanTitle } from "../peers/seam.ts";
import { countedTokens, eventsOfTypes } from "../store/events.ts";
import type { EventData, StartChatInput, StoredEvent, ToolCtx, ToolResult } from "../types.ts";
import { BUDGET_NOTE, later, thousands, watchBudgets } from "./budget.ts";
import { type ChildrenDeps, createChild, startedFrom } from "./create.ts";
import { createTriage } from "./triage.ts";

type Work = { steps: number; tokens: number; last?: EventData["msg.assistant"]; ended?: EventData["execution.ended"]; ownerJoined: boolean; overBudget: boolean };

// A task is desk's message from the parent, the one msg.user shape with `parent`.
function isTask(event: StoredEvent): boolean {
  const from = (event.data as EventData["msg.user"]).from;
  return event.type === "msg.user" && from !== undefined && "parent" in from;
}

function workSince(events: StoredEvent[], task: number): Work {
  const work: Work = { steps: 0, tokens: 0, ownerJoined: false, overBudget: false };
  // An execution that worked for another chat's message answers that chat,
  // so its steps and words aren't the task's.
  const forPeers = new Set<string>();
  for (const event of events.slice(task + 1)) {
    const data = event.data as { executionId?: string; peer?: unknown };
    if (event.type === "execution.started" && data.peer !== undefined) forPeers.add(data.executionId!);
    const isForPeer = data.executionId !== undefined && forPeers.has(data.executionId);
    if (isForPeer) continue;
    if (event.type === "msg.assistant") {
      work.last = event.data as EventData["msg.assistant"];
      work.steps += 1;
      work.tokens += countedTokens(work.last.usage);
    }
    if (event.type === "execution.ended") work.ended = event.data as EventData["execution.ended"];
    const isOwners = event.type === "msg.user" && (event.data as EventData["msg.user"]).from === undefined;
    if (isOwners) work.ownerJoined = true;
    if (event.type === "msg.system" && (event.data as EventData["msg.system"]).text.startsWith(BUDGET_NOTE)) work.overBudget = true;
  }
  return work;
}

function outcomeOf({ ended, overBudget }: Work): string {
  if (overBudget) return "stopped at its budget";
  if (!ended || ended.outcome === "cut") return "cut off";
  if (ended.error?.startsWith("step limit reached")) return "step limit";
  if (ended.outcome === "done" && ended.error !== undefined) return "cut off";
  return ended.outcome;
}

const workOf = (events: StoredEvent[]) => workSince(events, events.findLastIndex(isTask));

export function reportText(events: StoredEvent[], chat: string, title: string): string {
  const work = workOf(events);
  if (work.ownerJoined) return `The owner joined chat ${chat} after your task, so its replies stay there. Ask the owner.`;
  const steps = work.steps === 1 ? "1 step" : `${work.steps} steps`;
  const status = `Reply from chat "${title}" (${chat}): ${outcomeOf(work)}, ${steps}, ${thousands(work.tokens)} tokens`;
  const text = replyText(work.last?.content ?? []);
  return `${status}\n\n${text === "" ? "(it gave no text)" : text}`;
}

// Whether the parent already has this task's report: a note, or a
// start_chat or read_chat result, written after the task. Read from the log,
// so a restart doesn't forget it.
function isReported(db: Database, parent: string, chat: string, task: StoredEvent): boolean {
  const note = `[desk] Chat ${chat}, which this chat started, finished its task`;
  const ownerJoined = `The owner joined chat ${chat} after your task`;
  const since = eventsOfTypes(db, ["msg.system", "tool.ended"], parent).filter((event) => event.cursor > task.cursor);
  return since.some((event) => {
    if (event.type === "msg.system") return (event.data as EventData["msg.system"]).text.startsWith(note);
    const { output } = event.data as EventData["tool.ended"];
    if (output.startsWith(ownerJoined)) return true;
    // A cleaned title has no quote, so the id follows the first `" (`.
    return output.startsWith("Reply from chat ") && output.split('" (')[1]?.startsWith(`${chat}): `) === true;
  });
}

export function createChildren(deps: ChildrenDeps) {
  // The calls in flight waiting for each chat.
  const waiters = new Map<string, Set<() => void>>();
  watchBudgets(deps);
  const triage = createTriage(deps);

  // reply.ts publishes an end before it releases the thread and goes on with
  // what arrived meanwhile, so whether the chat is idle is asked a tick later.
  // A drain ends nothing: it leaves the chat's execution open for the next
  // desk. Its waiting calls return then, or they would hold the drain to its
  // whole grace period.
  deps.bus.subscribe((frame) => {
    if (frame.type !== "event") return;
    const { type, thread } = frame.event;
    if (type === "execution.ended") later(() => wentIdle(thread));
    if (type === "execution.drained") later(() => waiters.get(thread)?.forEach((done) => done()));
  });

  function wentIdle(chat: string) {
    if (deps.replies.isRunning(chat)) return;
    const waiting = waiters.get(chat);
    waiting?.forEach((done) => done());
    const row = deps.db.query<{ parent: string | null; parent_by: string | null; title: string }, [string]>("SELECT parent, parent_by, title FROM threads WHERE id = ?").get(chat);
    if (row?.parent_by !== "model") return;
    const events = deps.viewOf(chat);
    const task = events.findLast(isTask);
    // A waiting call takes the report as its result.
    if (!task || waiting || isReported(deps.db, row.parent!, chat, task)) return;
    const report = reportText(events, chat, cleanTitle(row.title));
    void triage.finished({ chat, parent: row.parent!, task, outcome: outcomeOf(workOf(events)), report });
  }

  // A triage a restart cut short runs again. Not at once: serve.ts makes the
  // reply loop before it connects to the model, and repairs what the last desk
  // left only after that, so this waits for desk's first event since then.
  // (The machine meter's frames come earlier, so they don't count.)
  const stopWaiting = deps.bus.subscribe((frame) => {
    if (frame.type !== "event") return;
    stopWaiting();
    later(() => {
      const children = deps.db.query<{ id: string }, []>("SELECT id FROM threads WHERE parent_by = 'model' AND archived = 0").all();
      for (const child of children) wentIdle(child.id);
    });
  });

  // Resolves once the chat is idle, or at once when the signal fires.
  function waitForChat(chat: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !deps.replies.isRunning(chat)) return Promise.resolve();
    return new Promise((resolve) => {
      const waiting = waiters.get(chat) ?? new Set();
      waiters.set(chat, waiting);
      const done = () => {
        waiting.delete(done);
        if (waiting.size === 0) waiters.delete(chat);
        signal.removeEventListener("abort", done);
        resolve();
      };
      waiting.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  async function waitThenReport(chat: string, title: string, signal: AbortSignal): Promise<ToolResult> {
    await waitForChat(chat, signal);
    if (signal.aborted) return { output: `Stopped waiting. Chat ${chat} goes on unless the owner stopped it too; read its reply later with read_chat.` };
    const isDrained = eventsOfTypes(deps.db, ["execution.ended", "execution.drained"], chat).at(-1)?.type === "execution.drained";
    if (isDrained) return { output: `desk is restarting while this waits for chat ${chat}. That chat goes on after the restart; read its reply with read_chat.` };
    return { output: reportText(deps.viewOf(chat), chat, title) };
  }

  async function startChat(input: StartChatInput, ctx: ToolCtx): Promise<ToolResult> {
    const started = await createChild(deps, input, ctx);
    if ("refused" in started) return { output: started.refused, isError: true };
    if (!input.wait) return { output: started.line };
    return waitThenReport(started.chat, started.title, ctx.signal);
  }

  async function readChat(read: { chat: string; wait?: boolean }, ctx: ToolCtx): Promise<ToolResult> {
    const from = startedFrom(deps, ctx.thread, read.chat);
    if (!from) return { output: `This chat didn't start chat ${read.chat}.`, isError: true };
    if (read.wait) return waitThenReport(read.chat, from.title, ctx.signal);
    if (!deps.replies.isRunning(read.chat)) return { output: reportText(deps.viewOf(read.chat), read.chat, from.title) };
    const work = workOf(deps.viewOf(read.chat));
    return { output: `Chat ${read.chat} is still working (step ${work.steps + 1}, ${thousands(work.tokens)} tokens so far).` };
  }

  return { startChat, waitForChat, readChat };
}
