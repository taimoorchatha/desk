// What a desk does at start with what the previous desk left behind. Running
// state stays in reply.ts, which passes in what this uses.
import type { Database } from "bun:sqlite";
import { eventsOfTypes, openExecutions } from "../store/events.ts";
import type { AppendInput, EventData, PeerStart, StoredEvent } from "../types.ts";
import type { CallLedger } from "./calls.ts";

const RESTARTED_OUTPUT = "desk restarted before this finished; it may or may not have taken effect";

// A move waits for the owner's click before it does anything, so an open card
// at a restart means nothing moved.
const NOT_RUN_OUTPUTS = {
  change_workspace: "desk restarted while the owner's card was open, so the move did not happen. This chat still works in the same folder.",
};

export type ResumeDeps = {
  db: Database;
  eventsOf: (thread: string) => StoredEvent[];
  append: (...inputs: AppendInput[]) => void;
  endOpenCalls: (thread: string, reply: CallLedger, output: string, notRunOutputs?: Record<string, string>) => void;
  settle: (thread: string, peer: PeerStart | undefined, goesOn: boolean, takesNext: boolean) => void;
  answerUnanswered: (working: Set<string | undefined>) => void;
  wake: (thread: string) => void;
};

// Ends each execution a previous desk left open when it died, then answers
// what still needs a reply. A tool is never run again: it may have acted.
export function resumeAfterRestart(deps: ResumeDeps): void {
  const open = openExecutions(deps.db);
  for (const { thread, executionId } of open) {
    const endedCalls = new Set<string>();
    let wasDrained = false;
    for (const event of deps.eventsOf(thread)) {
      const ended = event.data as EventData["tool.ended"];
      if (event.type === "tool.ended" && ended.executionId === executionId) endedCalls.add(ended.callId);
      const drained = event.data as EventData["execution.drained"];
      if (event.type === "execution.drained" && drained.executionId === executionId) wasDrained = true;
    }
    deps.endOpenCalls(thread, { executionId, endedCalls }, RESTARTED_OUTPUT, NOT_RUN_OUTPUTS);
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
