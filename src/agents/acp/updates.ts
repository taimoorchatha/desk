// One ACP `session/update` read as what desk writes (docs/spec/acp.md, decision 3).
// Pure: the turn runner keeps the state (text in flight, calls waiting for a card).
// The update comes from the agent, so every field is checked before it is used.
import type { ToolDisplay, ToolKind } from "../../types.ts";
import { capDisplay, capText } from "../../tools/registry.ts";
import { diffDisplay } from "../../tools/write-file.ts";

// What one update said about a call's result, each field only when the update
// carried it (ACP: "only the fields being changed need to be included"). The
// turn runner keeps the latest of each per call: `content` replaces the old
// content and its `display` together, an absent field leaves the old one alone.
type Reported = { content?: string; display?: ToolDisplay; rawOutput?: string };

export type AgentEvent =
  | { type: "text"; text: string }
  // rawKind is ACP's own kind (`delete`, `fetch`...); kind folds it into desk's five.
  | ({ type: "started"; callId: string; title: string; kind: ToolKind; rawKind: string; input: unknown; locations: string[] } & Reported)
  // Any status but done: only what changed, for the permission card.
  | ({ type: "updated"; callId: string; title?: string; input?: unknown; locations?: string[] } & Reported)
  | ({ type: "ended"; callId: string; status: "completed" | "error" } & Reported);

const FOLDED: Record<string, ToolKind> = {
  read: "read", edit: "edit", search: "search", execute: "execute",
  delete: "edit", move: "edit", fetch: "other", think: "other", switch_mode: "other",
};

// rawKind is the agent's, so `constructor` must not find a member.
export function foldKind(rawKind: string): ToolKind {
  return Object.hasOwn(FOLDED, rawKind) ? FOLDED[rawKind]! : "other";
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

// A tool call that arrives already finished gives two events, so this returns a list.
export function readUpdate(update: unknown): AgentEvent[] {
  if (!isObject(update)) return [];
  if (update.sessionUpdate === "agent_message_chunk") return readText(update);
  if (update.sessionUpdate === "tool_call") return readToolCall(update);
  if (update.sessionUpdate === "tool_call_update") return readToolUpdate(update);
  return [];
}

function readText(update: Json): AgentEvent[] {
  const block = update.content;
  const text = isObject(block) && block.type === "text" ? textOf(block.text) : undefined;
  return text ? [{ type: "text", text }] : [];
}

function readToolCall(update: Json): AgentEvent[] {
  const callId = textOf(update.toolCallId);
  if (!callId) return [];
  const rawKind = textOf(update.kind) ?? "other";
  const started: AgentEvent = {
    type: "started",
    callId,
    title: textOf(update.title) ?? rawKind,
    kind: foldKind(rawKind),
    rawKind,
    input: update.rawInput,
    locations: pathsOf(update.locations),
    ...readReported(update),
  };
  return [started, ...readEnd(callId, update)];
}

function readToolUpdate(update: Json): AgentEvent[] {
  const callId = textOf(update.toolCallId);
  if (!callId) return [];
  const ended = readEnd(callId, update);
  if (ended.length > 0) return ended;
  const changed: AgentEvent = { type: "updated", callId, ...readReported(update) };
  if (textOf(update.title)) changed.title = update.title as string;
  if (update.rawInput !== undefined) changed.input = update.rawInput;
  if (Array.isArray(update.locations)) changed.locations = pathsOf(update.locations);
  return [changed];
}

function readEnd(callId: string, update: Json): AgentEvent[] {
  const isFinished = update.status === "completed" || update.status === "failed";
  if (!isFinished) return [];
  const status = update.status === "completed" ? "completed" : "error";
  return [{ type: "ended", callId, status, ...readReported(update) }];
}

function readReported(update: Json): Reported {
  const reported: Reported = {};
  if (Array.isArray(update.content)) Object.assign(reported, readContent(update.content));
  const raw = update.rawOutput;
  const rawText = raw === undefined || raw === null ? undefined : (textOf(raw) ?? stringified(raw));
  if (rawText) reported.rawOutput = capText(rawText);
  return reported;
}

function readContent(content: unknown[]): Reported {
  const parts: string[] = [];
  let display: ToolDisplay | undefined;
  for (const item of content) {
    if (!isObject(item)) continue;
    const inner = isObject(item.content) ? item.content : undefined;
    if (item.type === "content" && inner?.type === "text" && textOf(inner.text)) parts.push(inner.text as string);
    if (item.type !== "diff" || !textOf(item.path)) continue;
    const after = textOf(item.newText) ?? "";
    parts.push(`${item.path}\n${after}`);
    const before = textOf(item.oldText);
    if (before === undefined || display) continue;
    // Stored the way desk's own edits are: changed lines with context, each string capped.
    const changes = diffDisplay(item.path as string, before, after);
    display = changes && capDisplay(changes);
  }
  const reported: Reported = { content: capText(parts.join("\n")) };
  if (display) reported.display = display;
  return reported;
}

// What the call's output is once its last update is in: content, then rawOutput.
export function outputOf(reported: Reported): string {
  return capText([reported.content, reported.rawOutput].filter(Boolean).join("\n"));
}

// An agent's value that cannot be stringified is left out: this reader never throws.
function stringified(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function pathsOf(locations: unknown): string[] {
  if (!Array.isArray(locations)) return [];
  return locations.flatMap((place) => (isObject(place) && textOf(place.path) ? [place.path as string] : []));
}
