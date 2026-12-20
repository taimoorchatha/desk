// The only producer of model input. It must stay pure: the same events give the
// same bytes, and appending an exchange only adds to the end, so the provider's
// prompt cache keeps hitting on everything said before.
import type Anthropic from "@anthropic-ai/sdk";
import { replyCalls, withoutThinking } from "../llm/content.ts";
import { ANTHROPIC, providerOf, takesEffortMessages } from "../llm/providers.ts";
import type { Effort, EventData, LlmRequest, ModelFacts, ReplyContent, StoredEvent } from "../types.ts";
import { activeCompaction, compactionTurn } from "./compacted.ts";
import { isBefore, threadOrder } from "./order.ts";

// The conversation items (msg.user, msg.assistant, tool.ended) in the order the
// model sees them. The API rejects history that differs from what the model saw
// when it answered, so the log order alone isn't enough:
// - a reply sits right after its parent, the last item of its request, even if
//   a user message was stored while it streamed;
// - tool results follow the reply that asked for them, in tool_use order, and
//   only the first tool.ended per call counts;
// - a queued message stored during an execution waits for its execution.ended
//   and is left out while that execution runs;
// - any other user message (a steer) goes in log order, after the results of
//   the step that was running when it arrived.
// "Log order" is the thread's order (order.ts), which every copy shares.
export function conversationOrder(logEvents: StoredEvent[]): StoredEvent[] {
  const events = threadOrder(logEvents);
  const firstResults = new Map<string, StoredEvent>();
  for (const event of events) {
    const callId = event.type === "tool.ended" ? (event.data as EventData["tool.ended"]).callId : undefined;
    if (callId !== undefined && !firstResults.has(callId)) firstResults.set(callId, event);
  }

  // Roots are placed in this order, each followed by its replies and results.
  const roots: StoredEvent[] = [];
  const itemIds = new Set([...firstResults.values()].map((result) => result.id));
  const repliesByParent = new Map<string, StoredEvent[]>();
  const queuedByExecution = new Map<string, StoredEvent[]>();
  let openExecution: string | undefined;
  for (const event of events) {
    const executionId = (event.data as { executionId?: string } | null)?.executionId;
    if (event.type === "execution.started") openExecution = executionId;
    if (event.type === "execution.ended") {
      roots.push(...(queuedByExecution.get(executionId!) ?? []));
      if (openExecution === executionId) openExecution = undefined;
    }
    if (event.type === "msg.assistant") {
      itemIds.add(event.id);
      const parent = event.parent ?? "";
      if (!itemIds.has(parent)) {
        roots.push(event);
        continue;
      }
      const siblings = repliesByParent.get(parent) ?? [];
      siblings.push(event);
      repliesByParent.set(parent, siblings);
      continue;
    }
    if (event.type !== "msg.user") continue;

    itemIds.add(event.id);
    const isQueued = (event.data as EventData["msg.user"]).delivery === "queue";
    const waitsForExecution = isQueued && openExecution !== undefined;
    if (!waitsForExecution) {
      roots.push(event);
      continue;
    }
    const waiting = queuedByExecution.get(openExecution!) ?? [];
    waiting.push(event);
    queuedByExecution.set(openExecution!, waiting);
  }

  const ordered: StoredEvent[] = [];
  function resultsOf(item: StoredEvent): StoredEvent[] {
    if (item.type !== "msg.assistant") return [];
    const results: StoredEvent[] = [];
    for (const call of replyCalls((item.data as EventData["msg.assistant"]).content)) {
      const result = firstResults.get(call.id);
      if (result) results.push(result);
    }
    return results;
  }
  // A step's results are placed together before anything that follows them,
  // so a reply can never split them. Each item is placed once: a reply that
  // reused an earlier call's id would otherwise follow its own result forever.
  const placedIds = new Set<string>();
  function place(item: StoredEvent) {
    const placed = [item, ...resultsOf(item)].filter((event) => !placedIds.has(event.id));
    for (const event of placed) placedIds.add(event.id);
    ordered.push(...placed);
    for (const parent of placed) {
      for (const reply of repliesByParent.get(parent.id) ?? []) place(reply);
    }
  }
  for (const root of roots) place(root);
  return ordered;
}

function userBlock(item: StoredEvent): Anthropic.ContentBlockParam {
  if (item.type === "msg.user") return { type: "text", text: (item.data as EventData["msg.user"]).text };
  const data = item.data as EventData["tool.ended"];
  const block: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: data.callId, content: resultContent(data) };
  if (data.status !== "completed") block.is_error = true;
  return block;
}

// A result without images stays a plain string, so older chats keep their
// bytes. With images: the text, then each image in stored order. The API
// rejects an empty text block, so an empty output sends none.
function resultContent(data: EventData["tool.ended"]): Anthropic.ToolResultBlockParam["content"] {
  if (!data.images?.length) return data.output;
  const text: Anthropic.TextBlockParam[] = data.output === "" ? [] : [{ type: "text", text: data.output }];
  const images = data.images.map((image): Anthropic.ImageBlockParam => ({
    type: "image",
    source: { type: "base64", media_type: image.mediaType, data: image.data },
  }));
  return [...text, ...images];
}

// Where a redacted event sits in the order. A tool.started isn't an item, so
// its call sits at the reply that holds the matching tool_use.
function positionOf(targetId: string, events: StoredEvent[], order: StoredEvent[]): number {
  const target = events.find((event) => event.id === targetId);
  // A note goes in with the first message stored after it (takeDueNotes).
  if (target?.type === "msg.system") return order.findIndex((item) => item.type === "msg.user" && isBefore(target, item));
  if (target?.type !== "tool.started") return order.findIndex((item) => item.id === targetId);
  const { callId } = target.data as EventData["tool.started"];
  return order.findIndex((item) => {
    if (item.type !== "msg.assistant") return false;
    return replyCalls((item.data as EventData["msg.assistant"]).content).some((call) => call.id === callId);
  });
}

// Replies that came after a redacted event but were stored before its
// redaction may quote the secret in their thinking. Thinking is signed and
// can't be edited, so those replies are sent without it. Replies stored after
// the redaction never saw the secret and keep theirs.
function repliesWithStaleThinking(events: StoredEvent[], order: StoredEvent[]): Set<string> {
  const stale = new Set<string>();
  for (const redaction of events) {
    if (redaction.type !== "event.redacted") continue;
    const { target } = redaction.data as EventData["event.redacted"];
    const from = positionOf(target, events, order);
    if (from === -1) continue;
    for (const item of order.slice(from + 1)) {
      const isOlderReply = item.type === "msg.assistant" && isBefore(item, redaction);
      if (isOlderReply) stale.add(item.id);
    }
  }
  return stale;
}

// When each event was first undone or redacted. Only compactions are undone.
function firstWithdrawals(events: StoredEvent[]): Map<string, StoredEvent> {
  const withdrawals = new Map<string, StoredEvent>();
  for (const event of events) {
    let target: string | undefined;
    if (event.type === "context.compaction_undone") target = (event.data as EventData["context.compaction_undone"]).compaction;
    if (event.type === "event.redacted") target = (event.data as EventData["event.redacted"]).target;
    if (target !== undefined && !withdrawals.has(target)) withdrawals.set(target, event);
  }
  return withdrawals;
}

// Replies stored while a since-withdrawn compaction was in force: their
// thinking was signed under its summary, not under the history sent now.
function repliesUnderWithdrawnCompactions(events: StoredEvent[], withdrawals: Map<string, StoredEvent>): Set<string> {
  const stale = new Set<string>();
  for (const compaction of events) {
    const withdrawal = withdrawals.get(compaction.id);
    if (compaction.type !== "context.compacted" || !withdrawal) continue;
    for (const reply of events) {
      const wasWrittenUnderIt = reply.type === "msg.assistant" && isBefore(compaction, reply) && isBefore(reply, withdrawal);
      if (wasWrittenUnderIt) stale.add(reply.id);
    }
  }
  return stale;
}

function replyBlocks(item: StoredEvent, dropThinking: boolean): ReplyContent {
  const content = (item.data as EventData["msg.assistant"]).content;
  return dropThinking ? withoutThinking(content) : [...content];
}

// Operator notes: a msg.system, and the file list of a checkpoint.restored.
// They go in as user text right after the first user message stored after
// them, so anything said later in that turn comes after them and each request
// still extends the last, even when one is stopped or fails before its reply.
// Not as a role "system" message: the API rejects a user message right after
// one, so a stopped request that ended in the note could never be extended.
function noteBlocks(notes: StoredEvent[]): Anthropic.TextBlockParam[] {
  const blocks: Anthropic.TextBlockParam[] = [];
  for (const note of notes) {
    if (note.type === "msg.system") {
      blocks.push({ type: "text", text: (note.data as EventData["msg.system"]).text });
      continue;
    }
    const { files } = note.data as EventData["checkpoint.restored"];
    if (files.length > 0) blocks.push({ type: "text", text: `Files the rewind restored:\n${files.join("\n")}` });
  }
  return blocks;
}

// The model and effort the thread's next reply uses: thread.created's, unless
// a later change says otherwise.
export function threadSettings(logEvents: StoredEvent[]): { model: string; effort: Effort } {
  const events = threadOrder(logEvents);
  const created = events.find((event) => event.type === "thread.created");
  if (!created) throw new Error("thread has no thread.created event");
  let { model, effort } = created.data as EventData["thread.created"];
  for (const event of events) {
    if (event.type === "thread.model_changed") model = (event.data as EventData["thread.model_changed"]).model;
    if (event.type === "thread.effort_changed") effort = (event.data as EventData["thread.effort_changed"]).effort;
  }
  return { model, effort };
}

// The provider the thread is pinned to, from its thread.created.
export function threadProvider(logEvents: StoredEvent[]): string {
  const created = threadOrder(logEvents).find((event) => event.type === "thread.created");
  if (!created) throw new Error("thread has no thread.created event");
  return providerOf(created.data as EventData["thread.created"]);
}

// The facts a chat on an endpoint pinned for this model, the first if two were.
function pinnedFacts(events: StoredEvent[], model: string): ModelFacts | undefined {
  const pin = events.find((event) => event.type === "thread.model_facts" && (event.data as EventData["thread.model_facts"]).model === model);
  if (!pin) return undefined;
  const { efforts, maxOutput } = pin.data as EventData["thread.model_facts"];
  return { efforts, maxOutput };
}

// The effort each compaction hid: the last change placed before an item it
// summarised, if that isn't the top-level effort. It is restated once, right
// after the first owner message after the last reply stored before that
// compaction: that message's reply is the first that needs it, and no kept
// turns or one step's tool results get split. A change placed since the cut
// makes it moot. Keyed by that message's id. A later compaction that keeps
// the message keeps the restatement too, so kept turns go exactly as sent.
// changesBefore[i]: how many changes the uncompacted request places before order[i].
function effortRestatements(order: StoredEvent[], changes: StoredEvent[], changesBefore: number[], compactions: StoredEvent[], topLevel: Effort): Map<string, Effort> {
  const restatements = new Map<string, Effort>();
  for (const compaction of compactions) {
    const cut = order.findIndex((item) => item.id === (compaction.data as EventData["context.compacted"]).through);
    const summarisedChanges = cut === -1 ? 0 : changesBefore[cut]!;
    if (summarisedChanges === 0) continue;
    const hidden = (changes[summarisedChanges - 1]!.data as EventData["thread.effort_changed"]).effort;
    if (hidden === topLevel) continue;

    const lastOldReply = order.findLastIndex((item) => item.type === "msg.assistant" && isBefore(item, compaction));
    const at = order.findIndex((item, index) => index > Math.max(cut, lastOldReply) && item.type === "msg.user");
    const noNewerChange = at !== -1 && changesBefore[at] === summarisedChanges;
    if (noNewerChange) restatements.set(order[at]!.id, hidden);
  }
  return restatements;
}

// endAt: stop right after this item and place no later effort change, to
// rebuild a request already sent (the compaction runner's request).
export function buildRequest(logEvents: StoredEvent[], opts: { maxTokens: number; endAt?: string }): LlmRequest {
  const events = threadOrder(logEvents);
  const created = events.find((event) => event.type === "thread.created");
  if (!created) throw new Error("thread has no thread.created event");
  const thread = created.data as EventData["thread.created"];
  const settings = threadSettings(events);
  const order = conversationOrder(events);

  // Roles must alternate, so neighbouring items of the same role merge into one
  // turn: tool results and steering text share a user turn, and two replies in
  // a row (#9) share an assistant turn.
  const messages: LlmRequest["messages"] = [];

  // A compaction's turn stands in for every item up to its `through`, and
  // starts the request (docs/spec/compaction.md, decision 4). Without one the
  // request is the one desk always built.
  const compaction = activeCompaction(events, order);
  const compacted = compaction?.data as EventData["context.compacted"] | undefined;
  const compactionMessage = compacted && compactionTurn(compacted, providerOf(thread), settings.model);
  if (compactionMessage) messages.push(compactionMessage);
  const lastSummarised = compacted ? order.findIndex((item) => item.id === compacted.through) : -1;
  const isStoredAfterCompaction = (event: StoredEvent) => compaction !== undefined && isBefore(compaction, event);

  // An effort change goes in as an effort message where it was made, which
  // keeps the top-level effort and so the cache. Changes are made only while
  // the thread is idle, so each one lands after everything already sent. A
  // model without effort messages gets the newest effort at the top instead.
  const usesEffortMessages = takesEffortMessages(providerOf(thread), settings.model);
  const effortChanges = usesEffortMessages ? events.filter((event) => event.type === "thread.effort_changed") : [];
  let nextChange = 0;
  // With no item given, places every change left.
  function placeEffortChanges(before?: StoredEvent) {
    while (nextChange < effortChanges.length) {
      const change = effortChanges[nextChange]!;
      if (before && !isBefore(change, before)) return;
      const { effort } = change.data as EventData["thread.effort_changed"];
      messages.push({ role: "system", content: [], output_config: { effort } });
      nextChange++;
    }
  }
  const notes = events.filter((event) => event.type === "msg.system" || event.type === "checkpoint.restored");
  let nextNote = 0;
  function takeDueNotes(item: StoredEvent): StoredEvent[] {
    const due: StoredEvent[] = [];
    while (item.type === "msg.user" && nextNote < notes.length && isBefore(notes[nextNote]!, item)) {
      due.push(notes[nextNote]!);
      nextNote++;
    }
    return due;
  }
  const withdrawals = firstWithdrawals(events);
  const staleThinking = repliesWithStaleThinking(events, order);
  for (const id of repliesUnderWithdrawnCompactions(events, withdrawals)) staleThinking.add(id);
  const liveCompactions = events.filter((event) => event.type === "context.compacted" && !withdrawals.has(event.id));
  // A kept reply's thinking stays valid only under the API's own summary:
  // every compaction since the reply was one, written by the reply's own
  // model. Replies after the active compaction keep theirs.
  function dropsThinking(reply: StoredEvent): boolean {
    if (staleThinking.has(reply.id)) return true;
    if (!compacted || isStoredAfterCompaction(reply)) return false;
    if (compactionMessage!.role === "user") return true;
    const { model } = reply.data as EventData["msg.assistant"];
    return liveCompactions.some((later) => {
      const { how, model: summaryModel } = later.data as EventData["context.compacted"];
      const isApisOwn = how === "anthropic" && summaryModel === model;
      return isBefore(reply, later) && !isApisOwn;
    });
  }

  // How many changes the uncompacted request places before each item. A
  // summarised item's changes were summarised with it, as were its notes.
  const changesBefore: number[] = [];
  let placed = 0;
  for (const item of order) {
    while (placed < effortChanges.length && isBefore(effortChanges[placed]!, item)) placed++;
    changesBefore.push(placed);
  }
  nextChange = lastSummarised === -1 ? 0 : changesBefore[lastSummarised]!;
  for (const item of order.slice(0, lastSummarised + 1)) takeDueNotes(item);
  const restatements = effortRestatements(order, effortChanges, changesBefore, liveCompactions, thread.effort);

  let reachedEnd = false;
  for (const item of order.slice(lastSummarised + 1)) {
    placeEffortChanges(item);
    const isReply = item.type === "msg.assistant";
    // The API rejects an empty assistant turn.
    // A pinned chat's replies are all Claude blocks or all Responses items, passed on as stored.
    const blocks = (isReply ? replyBlocks(item, dropsThinking(item)) : [userBlock(item), ...noteBlocks(takeDueNotes(item))]) as Anthropic.ContentBlockParam[];
    if (blocks.length === 0) continue;

    const role = isReply ? "assistant" : "user";
    const previous = messages.at(-1);
    const extendsPrevious = previous?.role === role && previous !== compactionMessage;
    if (extendsPrevious) (previous.content as Anthropic.ContentBlockParam[]).push(...blocks);
    else messages.push({ role, content: blocks } as LlmRequest["messages"][number]);
    const restated = restatements.get(item.id);
    if (restated) messages.push({ role: "system", content: [], output_config: { effort: restated } });
    // A request's last item ends it: what follows, even in the same turn, came later.
    reachedEnd = item.id === opts.endAt;
    if (reachedEnd) break;
  }
  if (!reachedEnd) placeEffortChanges();
  // Only a chat on an endpoint reads them.
  const facts = providerOf(thread) === ANTHROPIC ? undefined : pinnedFacts(events, settings.model);

  return {
    // Absent for an Anthropic chat, so its request keeps the bytes it always had.
    ...(thread.provider === undefined ? {} : { provider: thread.provider }),
    // Earlier replies' thinking goes back unchanged on a new model too: the API
    // drops the blocks that model can't read.
    model: settings.model,
    effort: usesEffortMessages ? thread.effort : settings.effort,
    system: thread.system,
    messages,
    tools: thread.tools ?? [],
    maxTokens: opts.maxTokens,
    ...(facts === undefined ? {} : { facts }),
  };
}
