// How a step's tool calls are grouped to run, and how each shows in the timeline.
import type Anthropic from "@anthropic-ai/sdk";
import type { ToolDef, ToolKind } from "../types.ts";

const MAX_PARALLEL = 8;

type ToolCall = Anthropic.ToolUseBlock;

// Neighbouring calls that change nothing run together; any other call runs alone.
export function batches(calls: ToolCall[], defs: ToolDef[]): ToolCall[][] {
  const groups: { parallel: boolean; calls: ToolCall[] }[] = [];
  for (const call of calls) {
    const parallel = defs.find((def) => def.name === call.name)?.parallel === true;
    const group = groups.at(-1);
    const joinsGroup = group !== undefined && parallel && group.parallel && group.calls.length < MAX_PARALLEL;
    if (joinsGroup) group.calls.push(call);
    else groups.push({ parallel, calls: [call] });
  }
  return groups.map((group) => group.calls);
}

// The timeline line for a call; one the tool can't parse still gets a title.
export function describe(call: ToolCall, defs: ToolDef[]): { title: string; kind: ToolKind } {
  const def = defs.find((candidate) => candidate.name === call.name);
  if (!def) return { title: call.name, kind: "other" };
  try {
    return { title: def.title(def.parse(call.input)), kind: def.kind };
  } catch {
    return { title: call.name, kind: def.kind };
  }
}
