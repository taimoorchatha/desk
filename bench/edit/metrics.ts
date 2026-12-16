// Every number about one task's thread, read from its events alone. The event
// log is the truth, so the same log always gives the same metrics.
import type { DeskEvent, EventData, Usage } from "../../src/types.ts";

const EDIT_TOOLS = new Set(["edit_file", "rename_symbol"]);

// The fixed first sentence of each refusal, as desk words it today.
const FAILURES: [string, RegExp][] = [
  ["not_found", /^old_text was not found in /],
  ["ambiguous", /^old_text matches \d+ places in /],
  // A third identical refusal adds a sentence, so nothing is anchored at the end.
  ["stale", /: read it first, it changed since you saw it/],
  ["stale", / changed since you read it, so this change was not made\./],
  ["invalid_input", /^Invalid input for /],
];

export function failureCategory(output: string): string {
  for (const [category, pattern] of FAILURES) {
    if (pattern.test(output)) return category;
  }
  return "other";
}

export type Metrics = {
  turns: number; // model calls: one per msg.assistant
  calls: Record<string, number>; // tool calls by name
  callsBeforeFirstEdit: number; // exploration
  editCalls: number;
  editsCompleted: number;
  failures: Record<string, number>; // failed edit calls by category
  tokens: Usage;
  charsToModel: number; // tool output the model read: a stand-in for tokens on the fake model
  wallMs: number; // execution.started to execution.ended, summed over executions
  toolMs: number;
  modelMs: number;
};

// The wall-clock milliseconds at the front of an event's hybrid logical clock.
const msOf = (event: DeskEvent) => Number(event.at.slice(0, 13));

export function taskMetrics(events: DeskEvent[]): Metrics {
  const m: Metrics = { turns: 0, calls: {}, callsBeforeFirstEdit: 0, editCalls: 0, editsCompleted: 0, failures: {}, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, charsToModel: 0, wallMs: 0, toolMs: 0, modelMs: 0 };
  const toolOf = new Map<string, string>();
  let edited = false;
  let startedMs = 0;
  for (const event of events) {
    if (event.type === "execution.started") startedMs = msOf(event);
    if (event.type === "execution.ended") m.wallMs += msOf(event) - startedMs;
    if (event.type === "msg.assistant") {
      const { usage } = event.data as EventData["msg.assistant"];
      m.turns++;
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) m.tokens[key] += usage[key];
    }
    if (event.type === "tool.started") {
      const started = event.data as EventData["tool.started"];
      toolOf.set(started.callId, started.name);
      m.calls[started.name] = (m.calls[started.name] ?? 0) + 1;
      if (started.kind === "edit") edited = true;
      if (!edited) m.callsBeforeFirstEdit++;
    }
    if (event.type !== "tool.ended") continue;
    const ended = event.data as EventData["tool.ended"];
    m.toolMs += ended.ms;
    m.charsToModel += ended.output.length;
    if (!EDIT_TOOLS.has(toolOf.get(ended.callId) ?? "")) continue;
    m.editCalls++;
    if (ended.status === "completed") {
      m.editsCompleted++;
      continue;
    }
    const category = failureCategory(ended.output);
    m.failures[category] = (m.failures[category] ?? 0) + 1;
  }
  m.modelMs = m.wallMs - m.toolMs;
  return m;
}
