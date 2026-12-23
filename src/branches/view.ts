// A branch's history is a view, built from events and never copied: what it
// inherits from the thread it forked, then its own events. The reply loop
// gives the request builder the view in place of a thread's raw events, and
// the builder doesn't change (docs/spec/branches.md). Pure, with no Bun
// APIs, so the browser can use it too.
import { replyCalls } from "../llm/content.ts";
import { isBefore } from "../loop/order.ts";
import { conversationOrder } from "../loop/request.ts";
import type { BranchPoint, EventData, StoredEvent } from "../types.ts";

// The event types a branch inherits: the conversation and what shapes its
// next request. A chat's own business (its title, archive, peers, claims)
// starts fresh in a branch, and so does an unknown type, whose data stays in
// its own thread. A package whose events a branch should inherit adds its
// types to this one list, as packages add their text fields to redactFields.
export const INHERITED = [
  "thread.model_changed", "thread.effort_changed", "thread.workspace_changed", "thread.model_facts",
  "msg.user", "msg.assistant", "tool.started", "tool.ended", "msg.system",
  "execution.started", "execution.ended",
  "perm.asked", "perm.answered", "perm.rule",
  "checkpoint.created", "checkpoint.restored", "event.redacted",
  "tools.changed", // M5a's, once it is built
  // Long chats: a branch stays compacted, and keeps the chat's compaction settings. A
  // context.prepared is left out on purpose, so a branch never applies its parent's.
  "context.compacted", "context.compaction_failed", "context.compaction_undone", "compaction.chat_set",
  // Observational memory: the log folds only passes whose end the branch kept, and
  // a branch keeps the owner's dismissals of what it inherited.
  "om.observed", "om.reflected", "om.suggestion_dismissed",
  // A chat on an agent (#117): a branch starts on the choices the agent offered
  // and the owner picked at the fork point, as a model chat keeps its model.
  "agent.options", "agent.option_set",
];

// The fields forkPrefix reads, across the types it looks into.
type Fields = { callId?: string; askId?: string; executionId?: string; target?: string };

function toolCalls(reply: StoredEvent): string[] {
  const { content } = reply.data as EventData["msg.assistant"];
  return replyCalls(content).map((call) => call.id);
}

// An agent's tool calls are in no reply's content: each is a tool.started of
// the reply's execution, between its text runs (src/agents/turn.ts). A branch
// keeps a call that a kept text run of its execution follows, and every call
// of a finished turn whose last text run it keeps.
function keptAgentCalls(read: StoredEvent[], items: Set<string>, ended: Set<string | undefined>): Set<string> {
  const modelCalls = new Set(read.filter((event) => event.type === "msg.assistant").flatMap(toolCalls));
  const lastReply = new Map<string, string>();
  const lastKeptReplyAt = new Map<string, number>();
  read.forEach((event, index) => {
    if (event.type !== "msg.assistant") return;
    const { executionId } = event.data as Fields;
    lastReply.set(executionId!, event.id);
    if (items.has(event.id)) lastKeptReplyAt.set(executionId!, index);
  });
  const kept = new Set<string>();
  read.forEach((event, index) => {
    if (event.type !== "tool.started") return;
    const { callId, executionId } = event.data as Fields;
    if (modelCalls.has(callId!)) return;
    const isBeforeKeptReply = index < (lastKeptReplyAt.get(executionId!) ?? -1);
    const isWholeTurn = ended.has(executionId) && items.has(lastReply.get(executionId!) ?? "");
    if (isBeforeKeptReply || isWholeTurn) kept.add(callId!);
  });
  return kept;
}

// The conversation items up to `after`, with its own results, which follow
// it in the order. None when `after` is null.
function itemsThrough(order: StoredEvent[], after: string | null): Set<string> {
  if (after === null) return new Set();
  let last = order.findIndex((item) => item.id === after);
  while (order[last + 1]?.type === "tool.ended") last++;
  return new Set(order.slice(0, last + 1).map((item) => item.id));
}

// What a branch inherits from the view it forked, `fromView`:
// 1. that view up to and including `through`, in its order;
// 2. of the inherited types only;
// 3. its conversation cut after `after`. A dropped reply takes its step with
//    it (its calls, their asks, its checkpoint), and a queued message still
//    waiting is dropped too. The owner's "always" rules stay;
// 4. nothing still open: an execution whose end wasn't read, or an ask with
//    no answer, belongs to the thread that runs it;
// 5. then every later redaction of an event it kept, since a redaction
//    reaches every branch that holds its target.
export function forkPrefix(fromView: StoredEvent[], after: string | null, through: string): StoredEvent[] {
  const inherits = new Set(INHERITED);
  const end = fromView.findIndex((event) => event.id === through);
  const read = fromView.slice(0, end + 1).filter((event) => inherits.has(event.type));
  const items = itemsThrough(conversationOrder(read), after);
  const keptReplies = read.filter((event) => event.type === "msg.assistant" && items.has(event.id));
  const answered = new Set(read.filter((event) => event.type === "perm.answered").map((event) => (event.data as Fields).askId));
  const ended = new Set(read.filter((event) => event.type === "execution.ended").map((event) => (event.data as Fields).executionId));
  const calls = new Set([...keptReplies.flatMap(toolCalls), ...keptAgentCalls(read, items, ended)]);
  const keptExecutions = new Set(keptReplies.map((reply) => (reply.data as Fields).executionId));

  const kept: StoredEvent[] = [];
  const keptIds = new Set<string>();
  const keptAsks = new Set<string>();
  // Each execution's latest reply: a step's checkpoint is taken right after
  // it. An agent takes its turn's one checkpoint before any reply, so that
  // one goes with its execution's replies.
  const stepReply = new Map<string, string>();
  for (const event of read) {
    const data = event.data as Fields;
    let keep = true;
    if (event.type === "msg.user" || event.type === "msg.assistant") keep = items.has(event.id);
    if (event.type === "tool.started" || event.type === "tool.ended") keep = calls.has(data.callId!);
    if (event.type === "perm.asked") keep = calls.has(data.callId!) && answered.has(data.askId);
    if (event.type === "perm.answered") keep = keptAsks.has(data.askId!);
    if (event.type === "checkpoint.created") {
      const replyBefore = stepReply.get(data.executionId!);
      keep = replyBefore === undefined ? keptExecutions.has(data.executionId) : items.has(replyBefore);
    }
    if (event.type === "execution.started") keep = ended.has(data.executionId);
    if (event.type === "event.redacted") keep = keptIds.has(data.target!);
    if (event.type === "msg.assistant") stepReply.set(data.executionId!, event.id);
    if (!keep) continue;
    kept.push(event);
    keptIds.add(event.id);
    if (event.type === "perm.asked") keptAsks.add(data.askId!);
  }
  const later = fromView.slice(end + 1);
  const laterRedactions = later.filter((event) => event.type === "event.redacted" && keptIds.has((event.data as Fields).target!));
  return [...kept, ...laterRedactions];
}

// Where the thread forked, from its own thread.created; undefined for a
// thread that isn't a branch.
export function branchOf(own: StoredEvent[]): BranchPoint | undefined {
  const created = own.find((event) => event.type === "thread.created");
  return (created?.data as EventData["thread.created"] | undefined)?.branch;
}

// The inherited part and the branch's own events, each in thread order, as
// one list in thread order. The part through the fork point was all stored
// before the branch existed, so it comes first, whole; only a later
// redaction falls among the branch's own events.
export function joinView(inherited: StoredEvent[], own: StoredEvent[]): StoredEvent[] {
  const view: StoredEvent[] = [];
  let next = 0;
  for (const event of own) {
    while (next < inherited.length && isBefore(inherited[next]!, event)) {
      view.push(inherited[next]!);
      next++;
    }
    view.push(event);
  }
  return view.concat(inherited.slice(next));
}

// A thread's view: for a branch, what it inherits from its parent's view,
// then its own events; any other thread is its own view. eventsOf gives a
// thread's own events in log order. The recursion ends at the chat's root,
// which the fork route keeps at most branches.maxDepth forks away.
export function branchView(eventsOf: (thread: string) => StoredEvent[], thread: string): StoredEvent[] {
  const own = eventsOf(thread);
  const branch = branchOf(own);
  if (!branch) return own;
  const inherited = forkPrefix(branchView(eventsOf, branch.from), branch.after, branch.through);
  return joinView(inherited, own);
}

// A reply whose step is still running: one of its calls has no result yet.
function isOpenStep(item: StoredEvent, results: Set<string>): boolean {
  return item.type === "msg.assistant" && toolCalls(item).some((callId) => !results.has(callId));
}

function resultsOf(view: StoredEvent[]): Set<string> {
  return new Set(view.filter((event) => event.type === "tool.ended").map((event) => (event.data as Fields).callId!));
}

// Where each event of the view is, except that a queued message sits at the
// execution.ended it waited for, as conversationOrder places it.
function placements(view: StoredEvent[]): Map<string, number> {
  const placed = new Map<string, number>();
  const waiting = new Map<string, string[]>();
  let open: string | undefined;
  view.forEach((event, index) => {
    placed.set(event.id, index);
    const { executionId } = event.data as Fields;
    if (event.type === "execution.started") open = executionId;
    if (event.type === "execution.ended") {
      for (const queued of waiting.get(executionId!) ?? []) placed.set(queued, index);
      if (open === executionId) open = undefined;
    }
    const isQueued = event.type === "msg.user" && (event.data as EventData["msg.user"]).delivery === "queue";
    if (isQueued && open !== undefined) waiting.set(open, [...(waiting.get(open) ?? []), event.id]);
  });
  return placed;
}

// Where a branch may fork at `at` (branches.md, "forkPoint"). "after" keeps
// `at`, a message or a reply with its results; "edit" keeps what comes before
// your message, which the branch then sends again. `through` reads at least to
// `at` and on to the newest place of every kept item: a steer is placed after
// results stored after it, and a queued message at its execution's end.
export function forkPoint(view: StoredEvent[], at: string, how: "after" | "edit"): { after: string | null; through: string } | { refused: string } {
  const event = view.find((candidate) => candidate.id === at);
  const isMessage = event?.type === "msg.user";
  const isReply = event?.type === "msg.assistant";
  if (!isMessage && !isReply) return { refused: "Branch from a message or a reply." };
  const isOwners = isMessage && (event.data as EventData["msg.user"]).from === undefined;
  if (how === "edit" && !isOwners) return { refused: "Only your own messages can be edited in a new branch." };

  const order = conversationOrder(view);
  const index = order.indexOf(event);
  if (index === -1) return { refused: "This message is waiting for the reply before it. Branch from it when that reply ends." };
  const after = how === "after" ? at : (order[index - 1]?.id ?? null);
  const keptIds = itemsThrough(order, after);
  const kept = order.filter((item) => keptIds.has(item.id));
  const results = resultsOf(view);
  if (kept.some((item) => isOpenStep(item, results))) return { refused: "This step is still running. Branch from it when it ends." };

  const placed = placements(view);
  const through = Math.max(placed.get(at)!, ...kept.map((item) => placed.get(item.id)!));
  return { after, through: view[through]!.id };
}

// What "Rewind files to this point" restores for a fork through `through`
// in the branch's `folder`, and whether files there may have changed since
// the fork point. A step snapshots before it changes files, so that is the
// first later checkpoint of the folder. An agent snapshots once, before its
// whole turn (src/agents/turn.ts): when the fork falls inside a turn whose
// agent ran tools after it, files may have changed, and the turn's own
// checkpoint holds the fork point's files only if no call came before it.
export function filesSinceFork(view: StoredEvent[], through: string, folder: string | undefined): { changed: boolean; checkpoint?: StoredEvent } {
  const throughIndex = view.findIndex((event) => event.id === through);
  const before = view.slice(0, throughIndex + 1);
  const later = view.slice(throughIndex + 1);
  const inFolder = (event: StoredEvent) => ((event.data as EventData["checkpoint.created"]).workspace ?? folder) === folder;
  const isCheckpoint = (event: StoredEvent) => event.type === "checkpoint.created" && inFolder(event);

  const modelCalls = new Set(view.filter((event) => event.type === "msg.assistant").flatMap(toolCalls));
  const openTurn = before.findLast((event) => event.type === "execution.started")?.data as Fields | undefined;
  const turnEnded = before.some((event) => event.type === "execution.ended" && (event.data as Fields).executionId === openTurn?.executionId);
  const turn = openTurn && !turnEnded ? openTurn.executionId : undefined;
  const isTurnsAgentCall = (event: StoredEvent) => {
    const data = event.data as Fields;
    return event.type === "tool.started" && data.executionId === turn && !modelCalls.has(data.callId!);
  };
  const turnWentOn = turn !== undefined && later.some(isTurnsAgentCall);
  if (!turnWentOn) {
    const checkpoint = later.find(isCheckpoint);
    return { changed: checkpoint !== undefined, checkpoint };
  }
  if (before.some(isTurnsAgentCall)) return { changed: true };
  const own = before.find((event) => isCheckpoint(event) && (event.data as Fields).executionId === turn);
  return own ? { changed: true, checkpoint: own } : { changed: true };
}

// The newest item a side question (/btw, /subtask) forks after: everything
// but the step still running. A reply stands for its results. null when the
// conversation has no item yet.
export function lastCompleteItem(view: StoredEvent[]): string | null {
  const order = conversationOrder(view);
  const results = resultsOf(view);
  const open = order.findIndex((item) => isOpenStep(item, results));
  const complete = open === -1 ? order : order.slice(0, open);
  return complete.findLast((item) => item.type !== "tool.ended")?.id ?? null;
}

// Where a side question (/btw, /subtask) forks: after its last complete item,
// and through any compaction stored since, which is the chat as it stands
// (compaction.md, decision 10). A btw never compacts itself, so without it the
// first request would be the full history the chat was compacted to escape.
const COMPACTION_TYPES = ["context.compacted", "context.compaction_failed", "context.compaction_undone", "compaction.chat_set"];

export function sideTopicPoint(view: StoredEvent[], after: string): { after: string | null; through: string } | { refused: string } {
  const point = forkPoint(view, after, "after");
  if ("refused" in point) return point;
  const throughIndex = view.findIndex((event) => event.id === point.through);
  const newestCompaction = view.findLastIndex((event) => COMPACTION_TYPES.includes(event.type));
  if (newestCompaction <= throughIndex) return point;
  return { after: point.after, through: view[newestCompaction]!.id };
}
