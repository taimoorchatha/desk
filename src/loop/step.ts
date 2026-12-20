// One step of a reply: asks the model once, stores its answer with the tool
// calls it made, then runs them. Whether a thread is running stays in
// reply.ts: a step works on the reply it is handed and reads the drain
// through isDraining.
import { refuseCalls } from "../branches/btw.ts";
import { replyCalls } from "../llm/content.ts";
import { ANTHROPIC } from "../llm/providers.ts";
import type { createClaims } from "../peers/claims.ts";
import { acceptShownChanges } from "../tools/write-file.ts";
import type { AppendInput, EventData, Llm, StoredEvent, ToolCtx, ToolDef } from "../types.ts";
import type { createWorkspaceContexts } from "../workspace/context.ts";
import type { createAsks } from "./asks.ts";
import { batches, type createCalls, describe } from "./calls.ts";
import type { RunningReply } from "./reply.ts";
import { buildRequest, conversationOrder } from "./request.ts";
import { type StreamDeps, streamWithRetries } from "./stream.ts";

const MOVED_OUTPUT = "Not run: this chat moved to another folder earlier in this step. Call it again to run it in the new folder.";

type Ended = EventData["execution.ended"];

// What a step needs from createReplies, built there once.
export type StepDeps = {
  llm: Llm;
  maxTokens: number;
  stream: StreamDeps;
  eventsOf: (thread: string) => StoredEvent[];
  append: (...inputs: AppendInput[]) => void;
  calls: Pick<ReturnType<typeof createCalls>, "endCalls" | "runCall" | "checkpointStep">;
  asks: ReturnType<typeof createAsks>;
  contexts: Pick<ReturnType<typeof createWorkspaceContexts>, "movedSince">;
  claims: Pick<ReturnType<typeof createClaims>, "afterCommand">;
  isDraining: () => boolean;
};

// Asks the model once, stores its answer and runs the tools it called.
// Returns how the execution ends, or undefined when the model needs another step.
export async function step(deps: StepDeps, thread: string, reply: RunningReply, defs: ToolDef[], ctx: ToolCtx, stepNumber: number, sideQuestion: boolean): Promise<Ended | undefined> {
  const { append, asks, contexts, claims } = deps;
  const { endCalls, runCall, checkpointStep } = deps.calls;
  const { executionId } = reply;
  let events = deps.eventsOf(thread);
  let request = buildRequest(events, { maxTokens: deps.maxTokens });
  // A chat on an endpoint pins its model's facts in the log before its first
  // request to that model, so a later change to the server's list, a Refresh
  // or a restart never changes the bytes of its requests (invariant 3).
  const { provider } = request;
  const isOnEndpoint = provider !== undefined && provider !== ANTHROPIC;
  if (isOnEndpoint && request.facts === undefined && deps.llm.modelFacts) {
    const facts = await deps.llm.modelFacts(provider, request.model);
    append({ thread, type: "thread.model_facts", data: { model: request.model, ...facts } });
    events = deps.eventsOf(thread);
    request = buildRequest(events, { maxTokens: deps.maxTokens });
  }
  // The reply answers what the model saw, not messages that arrive while it streams.
  const parent = conversationOrder(events).at(-1)?.id;

  const result = await streamWithRetries(deps.stream, thread, reply, request, ctx.signal);

  // The answer and its tool.started events go in one transaction, so no crash
  // can leave a tool_use the log doesn't know was started.
  const calls = replyCalls(result.content);
  const used = calls.length > 0 ? usedCallIds(events) : new Set<string>();
  const reused = calls.find((call) => used.has(call.id));
  if (reused) throw new Error(`The model sent a tool call with an id this chat had already used (${reused.id.slice(0, 40)}), so desk can't tell which result belongs to it.`);
  const stepEvents: AppendInput[] = [{ thread, type: "msg.assistant", parent, data: { executionId, ...result } }];
  for (const call of calls) {
    const data = { executionId, callId: call.id, name: call.name, input: call.input, ...describe(call, defs) };
    stepEvents.push({ thread, type: "tool.started", data });
  }

  // Tools run only on stop_reason "tool_use". Otherwise each call still gets a
  // result in the same transaction, so every tool_use stays paired.
  const isCut = calls.length > 0 && result.stopReason !== "tool_use";
  if (isCut) {
    const output = result.stopReason === "refusal" ? "the reply was refused" : "reply was cut off before this ran";
    const aborted = calls.map((call) => ({ executionId, callId: call.id, status: "aborted" as const, output, ms: 0 }));
    endCalls(thread, reply, aborted, stepEvents);
    reply.text = "";
    return { executionId, outcome: "done", error: `the reply stopped (${result.stopReason}) before its tools ran` };
  }
  // A side question's calls end refused with the reply that made them: none
  // runs, asks or takes a checkpoint (src/branches/btw.ts).
  if (sideQuestion && calls.length > 0) {
    endCalls(thread, reply, refuseCalls(executionId, calls), stepEvents);
    reply.text = "";
    return undefined;
  }
  append(...stepEvents);
  reply.text = "";
  if (calls.length === 0) return { executionId, outcome: "done" };

  const { commit, unrewindable, unrecorded } = await checkpointStep(thread, reply, stepNumber, calls, defs, ctx.workspace);

  for (const batch of batches(calls, defs)) {
    if (reply.stopped || deps.isDraining()) break;
    // A move applies from the next step, so the rest of this one isn't run:
    // a write the model meant for the new folder would land in the old one.
    if (contexts.movedSince(thread, ctx.workspace)) {
      const notRun = calls.filter((call) => !reply.endedCalls.has(call.id));
      endCalls(thread, reply, notRun.map((call) => ({ executionId, callId: call.id, status: "error" as const, output: MOVED_OUTPUT, ms: 0 })));
      break;
    }
    // A tool that ignores Stop is abandoned after the grace period; the
    // single writer then drops its late result.
    const runs = batch.map((call) => runCall(asks, thread, reply, call, defs, ctx, { unrewindable: unrewindable.includes(call), unrecorded }));
    await Promise.race([Promise.all(runs), reply.abandoned]);
  }
  acceptShownChanges(ctx.seen);
  const ranCommand = calls.some((call) => call.name === "run_command");
  if (commit && ranCommand) await claims.afterCommand(thread, ctx.workspace, commit);
  return undefined;
}

// Each result pairs with its call by id. A compaction drops the summarised
// calls from the request, so a provider's own check against the request can't
// see them; only the chat's log can. Nothing of a reply that reuses one is stored.
function usedCallIds(events: StoredEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type === "tool.started") ids.add((event.data as EventData["tool.started"]).callId);
  }
  return ids;
}
