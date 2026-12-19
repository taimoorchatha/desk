// What a desk does at start with what the previous desk left behind. Running
// state stays in reply.ts, which passes in what this uses.
import type { Database } from "bun:sqlite";
import type { ToolCall } from "../llm/content.ts";
import { eventsOfTypes, openExecutions } from "../store/events.ts";
import type { AppendInput, EventData, PeerStart, StoredEvent, ToolDef } from "../types.ts";
import { batches, type CallLedger } from "./calls.ts";

const RESTARTED_OUTPUT = "desk restarted before this finished; it may or may not have taken effect";

// A move or a chat outside the folder waits for the owner's click before it
// does anything, so an open card at a restart means nothing happened.
const NOT_RUN_OUTPUTS = {
  change_workspace: "desk restarted while the owner's card was open, so the move did not happen. This chat still works in the same folder.",
  start_chat: "desk restarted while the owner's card was open, so no chat was started.",
};

// tools: the reply loop's, whose onRestart words a cut call of theirs.
export type ResumeDeps = {
  db: Database;
  eventsOf: (thread: string) => StoredEvent[];
  append: (...inputs: AppendInput[]) => void;
  endCalls: (thread: string, reply: CallLedger, results: EventData["tool.ended"][]) => void;
  endOpenCalls: (thread: string, reply: CallLedger, output: string, notRunOutputs?: Record<string, string>) => void;
  tools: ToolDef[];
  settle: (thread: string, peer: PeerStart | undefined, goesOn: boolean, takesNext: boolean) => void;
  answerUnanswered: (working: Set<string | undefined>) => void;
  wake: (thread: string) => void;
};

// The open calls that may have started: those in the step's first batch
// that still has one open. tool.started is written for every call of a step
// before any runs, and a batch starts only once the one before it has ended,
// so the calls in later batches never ran.
function mayHaveStarted(events: StoredEvent[], executionId: string, endedCalls: Set<string>, tools: ToolDef[]): Set<string> {
  const isAnswer = (event: StoredEvent) => event.type === "msg.assistant" && (event.data as EventData["msg.assistant"]).executionId === executionId;
  const step = events.slice(events.findLastIndex(isAnswer) + 1);
  const calls: ToolCall[] = [];
  for (const event of step) {
    const started = event.data as EventData["tool.started"];
    const isThisExecution = event.type === "tool.started" && started.executionId === executionId;
    if (isThisExecution) calls.push({ id: started.callId, name: started.name, input: started.input });
  }
  const open = batches(calls, tools).find((batch) => batch.some((call) => !endedCalls.has(call.id))) ?? [];
  return new Set(open.map((call) => call.id));
}

// A call of a tool that knows what goes on without it, such as a chat it
// started, ends in the tool's own words. One whose card was still open, or
// that waited behind another call, never ran, so it keeps the generic or
// not-run line.
function ownRestartResults(events: StoredEvent[], thread: string, ledger: CallLedger, tools: ToolDef[]): EventData["tool.ended"][] {
  const { executionId } = ledger;
  const mayStart = mayHaveStarted(events, executionId, ledger.endedCalls, tools);
  const answered = new Set(events.filter((event) => event.type === "perm.answered").map((event) => (event.data as EventData["perm.answered"]).askId));
  const waitingOnOwner = new Set<string>();
  for (const event of events) {
    const asked = event.data as EventData["perm.asked"];
    const isOpenAsk = event.type === "perm.asked" && asked.executionId === executionId && !answered.has(asked.askId);
    if (isOpenAsk) waitingOnOwner.add(asked.callId);
  }
  const results: EventData["tool.ended"][] = [];
  for (const event of events) {
    const started = event.data as EventData["tool.started"];
    const isThisExecution = event.type === "tool.started" && started.executionId === executionId;
    if (!isThisExecution || waitingOnOwner.has(started.callId) || !mayStart.has(started.callId)) continue;
    const onRestart = tools.find((tool) => tool.name === started.name)?.onRestart;
    if (onRestart) results.push({ executionId, callId: started.callId, status: "aborted", output: onRestart(started, thread), ms: 0 });
  }
  return results;
}

// Ends each execution a previous desk left open when it died, then answers
// what still needs a reply. A tool is never run again: it may have acted.
export function resumeAfterRestart(deps: ResumeDeps): void {
  const open = openExecutions(deps.db);
  for (const { thread, executionId } of open) {
    const endedCalls = new Set<string>();
    let wasDrained = false;
    const events = deps.eventsOf(thread);
    for (const event of events) {
      const ended = event.data as EventData["tool.ended"];
      if (event.type === "tool.ended" && ended.executionId === executionId) endedCalls.add(ended.callId);
      const drained = event.data as EventData["execution.drained"];
      if (event.type === "execution.drained" && drained.executionId === executionId) wasDrained = true;
    }
    // The tools' own words first: the ledger then skips those calls.
    const ledger = { executionId, endedCalls };
    deps.endCalls(thread, ledger, ownRestartResults(events, thread, ledger, deps.tools));
    deps.endOpenCalls(thread, ledger, RESTARTED_OUTPUT, NOT_RUN_OUTPUTS);
    const cut: EventData["execution.ended"] = wasDrained ? { executionId, outcome: "cut", drained: true } : { executionId, outcome: "cut" };
    deps.append({ thread, type: "execution.ended", data: cut });
  }
  // A cut execution still works for its message, which is answered once
  // the thread goes idle.
  for (const { thread, peer } of open) deps.settle(thread, peer, true, true);
  deps.answerUnanswered(new Set(open.map((execution) => execution.peer?.message)));
  // Messages a desk that died stored but never took in.
  const waiting = new Set(eventsOfTypes(deps.db, ["peer.pending"]).map((event) => event.thread));
  for (const thread of waiting) deps.wake(thread);
}
