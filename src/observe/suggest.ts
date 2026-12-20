// Suggested memories (docs/spec/observational-memory.md, decision 10): the
// observer's lines tagged "lasting" become suggestions the owner keeps or
// dismisses. Nothing here reaches a prompt on its own: Keep saves a reviewed
// memory through the memory store, which checks the size and the secrets
// again, and the owner's folder switch (consent.ts, a guard rail) may save a
// folder's line unreviewed, which then reaches new chats only through recall.
// Reviewed like a guard rail: the peer rule, so another chat's words never
// become a memory.
import type { Database } from "bun:sqlite";
import { branchView } from "../branches/view.ts";
import { scanSecrets } from "../import/secrets.ts";
import { threadOrder } from "../loop/order.ts";
import { savesWithoutAsking } from "../memory/consent.ts";
import type { MemoryScope } from "../memory/events.ts";
import { listMemories, type MemoryResult, saveMemory } from "../memory/store.ts";
import { appendEvent, eventsOfTypes, threadEvents, threadWorkspace } from "../store/events.ts";
import { swappedFolder } from "../tools/paths.ts";
import type { EventData, StoredEvent } from "../types.ts";
import type { ObserveEventData } from "./events.ts";
import { observationText } from "./log.ts";
import { rangeItems } from "./range.ts";

type Clock = { tick(): string };
type Observed = ObserveEventData["om.observed"];

// Whose words a line reports: the owner's, or a source's the observer read.
export type Tag = "owner" | "from a file" | "from a tool";

// One lasting line of one pass. line counts from 1 in the pass's text; raw
// is the line as the log shows it, text the note without time, priority or tag.
export type LastingLine = { observed: string; line: number; raw: string; text: string; tag: Tag };

// askAlways: the chat reads text the owner didn't write (a model-started
// child, or Find memories), so even the folder switch never saves it.
export type Suggestion = LastingLine & { thread: string; at: string; askAlways?: true };

export type Pick = { observed: string; line: number };

const LASTING = /^\s*- \(\d{1,2}:\d{2}\) \[(?:high|medium|low|done)\] (.*?)\s*\(lasting, (owner|from a file|from a tool)\)\s*$/;

export function lastingLines(pass: StoredEvent): LastingLine[] {
  const lines = observationText((pass.data as Observed).content).split("\n");
  const found: LastingLine[] = [];
  lines.forEach((raw, index) => {
    const match = LASTING.exec(raw);
    if (!match || match[1]!.trim() === "") return;
    found.push({ observed: pass.id, line: index + 1, raw, text: match[1]!.trim(), tag: match[2] as Tag });
  });
  return found;
}

const keyOf = (pick: Pick) => `${pick.observed}:${pick.line}`;

// Lines already kept (saved by Keep or the switch, forgotten or not) and
// lines dismissed, anywhere: a branch shows its parent's passes, and a line
// dealt with in one place is dealt with everywhere.
function dealtWith(db: Database): { kept: Set<string>; dismissed: Set<string> } {
  const kept = new Set<string>();
  for (const memory of listMemories(db)) {
    if ("observed" in memory.by) kept.add(keyOf(memory.by));
  }
  const dismissed = new Set(eventsOfTypes(db, ["om.suggestion_dismissed"]).map((event) => keyOf(event.data as Pick)));
  return { kept, dismissed };
}

const hasSecret = (text: string) => scanSecrets(text, "flag").findings.length > 0;

// The chat's root thread.created: a branch keeps its root's prompt and pins nothing of its own.
function asksAlways(db: Database, thread: string): boolean {
  let created = eventsOfTypes(db, ["thread.created"], thread)[0];
  const branch = (created?.data as EventData["thread.created"] | undefined)?.branch;
  if (branch) created = eventsOfTypes(db, ["thread.created"], branch.chat)[0];
  const data = created?.data as EventData["thread.created"] | undefined;
  const isModelChild = data?.parent?.by === "model";
  const pinned = data?.memory;
  const isPinnedAsking = pinned !== undefined && "askAlways" in pinned && pinned.askAlways === true;
  return isModelChild || isPinnedAsking;
}

// Executions another chat started, read from the log of every chat whose
// items the view holds. Not from the view: a branch forked inside a peer
// execution inherits its steps but not its execution.started.
function peerRunsOf(db: Database, view: StoredEvent[]): Set<string> {
  const peerRuns = new Set<string>();
  for (const thread of new Set(view.map((event) => event.thread))) {
    for (const event of eventsOfTypes(db, ["execution.started"], thread)) {
      const started = event.data as EventData["execution.started"];
      if (started.peer) peerRuns.add(started.executionId);
    }
  }
  return peerRuns;
}

// The peer rule: a pass whose range holds any of an execution another chat
// started, or the line desk writes for that chat's message, may have copied
// that chat's words, so none of its lines is suggested.
function holdsPeerWork(db: Database, view: StoredEvent[], pass: StoredEvent): boolean {
  const peerRuns = peerRunsOf(db, view);
  const { from, through } = pass.data as Observed;
  return rangeItems(view, from, through).some((item) => {
    const data = item.data as { executionId?: string; from?: { peer?: string } };
    const isPeerMessage = item.type === "msg.user" && data.from?.peer !== undefined;
    const isPeerRun = data.executionId !== undefined && peerRuns.has(data.executionId);
    return isPeerMessage || isPeerRun;
  });
}

// A pass's lines as they stand: none from a redacted pass or from peer work.
function usableLines(db: Database, view: StoredEvent[], pass: StoredEvent): LastingLine[] {
  const isRedacted = view.some((event) => event.type === "event.redacted" && (event.data as EventData["event.redacted"]).target === pass.id);
  if (isRedacted || holdsPeerWork(db, view, pass)) return [];
  return lastingLines(pass);
}

const viewOf = (db: Database, thread: string) => threadOrder(branchView((id) => threadEvents(db, id), thread));

// Every waiting suggestion, oldest pass first; threads: only these chats' passes.
export function listSuggestions(db: Database, threads?: string[]): Suggestion[] {
  const { kept, dismissed } = dealtWith(db);
  const passes = eventsOfTypes(db, ["om.observed"]).filter((pass) => threads === undefined || threads.includes(pass.thread));
  const views = new Map<string, StoredEvent[]>();
  const asking = new Map<string, boolean>();
  const suggestions: Suggestion[] = [];
  for (const pass of passes) {
    if (!views.has(pass.thread)) {
      views.set(pass.thread, viewOf(db, pass.thread));
      asking.set(pass.thread, asksAlways(db, pass.thread));
    }
    for (const line of usableLines(db, views.get(pass.thread)!, pass)) {
      const isTaken = kept.has(keyOf(line)) || dismissed.has(keyOf(line));
      if (isTaken || hasSecret(line.text)) continue;
      const askAlways = asking.get(pass.thread) ? { askAlways: true as const } : {};
      suggestions.push({ ...line, thread: pass.thread, at: pass.at, ...askAlways });
    }
  }
  return suggestions;
}

// The lasting lines of the passes in a chat's view, its inherited ones
// included, that the owner may still keep: dismissed ones too, since the
// Observations panel is the owner choosing, not desk suggesting.
export function keepableLines(db: Database, view: StoredEvent[]): (LastingLine & { dismissed: boolean })[] {
  const { kept, dismissed } = dealtWith(db);
  const lines = view.filter((event) => event.type === "om.observed").flatMap((pass) => usableLines(db, view, pass));
  return lines.filter((line) => !kept.has(keyOf(line)) && !hasSecret(line.text)).map((line) => ({ ...line, dismissed: dismissed.has(keyOf(line)) }));
}

// One line the owner named, or why it can't be kept or dismissed.
function findLine(db: Database, pick: Pick): { pass: StoredEvent; line: LastingLine } | { refused: string } {
  const pass = eventsOfTypes(db, ["om.observed"]).find((event) => event.id === pick.observed);
  if (!pass) return { refused: `No observation pass has the id ${pick.observed}.` };
  const view = viewOf(db, pass.thread);
  if (holdsPeerWork(db, view, pass)) return { refused: "This line may quote another chat's message, so desk won't keep it. Add it yourself in Settings → Memory if you want it." };
  const line = usableLines(db, view, pass).find((each) => each.line === pick.line);
  if (!line) return { refused: `Line ${pick.line} of that pass isn't a lasting observation.` };
  if (dealtWith(db).kept.has(keyOf(pick))) return { refused: "This line is already kept." };
  return { pass, line };
}

export type Keep = Pick & { scope: MemoryScope; text?: string };

// The owner's Keep: a reviewed memory, by the line it came from. The owner
// may change the text first; the store checks it either way.
export function keepSuggestion(db: Database, node: string, clock: Clock, keep: Keep): MemoryResult {
  const found = findLine(db, keep);
  if ("refused" in found) return found;
  const by = { thread: found.pass.thread, observed: keep.observed, line: keep.line, asked: "suggested" as const };
  return saveMemory(db, node, clock, { text: keep.text ?? found.line.text, scope: keep.scope, by, reviewed: true });
}

// The owner's Dismiss, stored in the chat whose pass wrote the line.
export function dismissSuggestion(db: Database, node: string, clock: Clock, pick: Pick): { event: StoredEvent } | { refused: string } {
  const found = findLine(db, pick);
  if ("refused" in found) return found;
  if (dealtWith(db).dismissed.has(keyOf(pick))) return { refused: "This line is already dismissed." };
  const data: ObserveEventData["om.suggestion_dismissed"] = { observed: pick.observed, line: pick.line };
  return { event: appendEvent(db, node, clock, { thread: found.pass.thread, type: "om.suggestion_dismissed", data }) };
}

// A new pass in a folder whose switch is on: each of its lasting lines is
// saved at once for that folder, unreviewed, and asked "rule". Never for
// every chat, never from peer work, a model-started child or Find memories,
// and never through a folder swapped for a link. consent.ts decides.
export function saveUnasked(db: Database, node: string, clock: Clock, permissionsFile: string, pass: StoredEvent): StoredEvent[] {
  const folder = threadWorkspace(db, pass.thread);
  if (folder === undefined || swappedFolder(folder) !== undefined) return [];
  const askAlways = asksAlways(db, pass.thread);
  if (!savesWithoutAsking(permissionsFile, { scope: { folder }, askAlways })) return [];
  const { kept, dismissed } = dealtWith(db);
  const saved: StoredEvent[] = [];
  for (const line of usableLines(db, viewOf(db, pass.thread), pass)) {
    const isTaken = kept.has(keyOf(line)) || dismissed.has(keyOf(line));
    if (isTaken || hasSecret(line.text)) continue;
    const by = { thread: pass.thread, observed: pass.id, line: line.line, asked: "rule" as const };
    const result = saveMemory(db, node, clock, { text: line.text, scope: { folder }, by, reviewed: false });
    if ("event" in result) saved.push(result.event);
  }
  return saved;
}
