// What a desk does at start with what the previous desk left behind. Running
// state stays in reply.ts, which passes in what this uses.
import type { Database } from "bun:sqlite";
import { eventsOfTypes, openExecutions } from "../store/events.ts";
import type { AppendInput, EventData, PeerStart, StoredEvent } from "../types.ts";
import type { CallLedger } from "./calls.ts";

const RESTARTED_OUTPUT = "desk restarted before this finished; it may or may not have taken effect";

export type ResumeDeps = {
  db: Database;
  eventsOf: (thread: string) => StoredEvent[];
  append: (...inputs: AppendInput[]) => void;
  endOpenCalls: (thread: string, reply: CallLedger, output: string) => void;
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
    for (const event of deps.eventsOf(thread)) {
      const ended = event.data as EventData["tool.ended"];
      if (event.type === "tool.ended" && ended.executionId === executionId) endedCalls.add(ended.callId);
    }
    deps.endOpenCalls(thread, { executionId, endedCalls }, RESTARTED_OUTPUT);
    deps.append({ thread, type: "execution.ended", data: { executionId, outcome: "cut" } });
  }
  // A cut execution still works for its message, which is answered once
  // the thread goes idle.
  for (const { thread, peer } of open) deps.settle(thread, peer, true, true);
  deps.answerUnanswered(new Set(open.map((execution) => execution.peer?.message)));
  // Messages a desk that died stored but never took in.
  const waiting = new Set(eventsOfTypes(deps.db, ["peer.pending"]).map((event) => event.thread));
  for (const thread of waiting) deps.wake(thread);
}
