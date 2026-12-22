// The only part of import that appends events (docs/spec/import.md, decisions
// 3, 5 and 6). A chat's events go in slices, each one outer transaction, with
// a yield to the event loop between them, so a big import keeps within
// isolation.md's stall budget while a reply streams on.
import type { Database } from "bun:sqlite";
import type { Bus } from "../bus.ts";
import type { SearchIndex } from "../search/index.ts";
import { appendEvent } from "../store/events.ts";
import type { AppendInput, EventData, StoredEvent } from "../types.ts";
import { createdEvent, messageEvents, type ChatToImport } from "./events.ts";
import type { Plan } from "./existing.ts";

// events and ms end a slice, whichever comes first. The CLI, while desk is
// stopped, takes bigger slices. It still yields, so it hears Ctrl-C mid-write;
// that measured about as fast.
export type Slices = { events: number; ms: number; yields: boolean };
export const RUNNING_DESK: Slices = { events: 300, ms: 15, yields: true };
export const STOPPED_DESK: Slices = { events: 2000, ms: Infinity, yields: true };
const WHILE_A_REPLY_RUNS = 100;

// replyRunning: whether any reply is running, as reply.ts says; slices shrink
// then. search: caught up after each slice, so it never indexes a whole
// import at once.
export type WriteDeps = {
  db: Database;
  node: string;
  clock: { tick(): string };
  bus?: Bus;
  search?: SearchIndex | null;
  replyRunning?: () => boolean;
  slices?: Slices;
  now?: () => number;
};

// A finding's message is the item's place; absent means the chat's title.
export type Finding = { message?: number; kind: string; mask: string; replaced: boolean };

// A chat as the worker hands it over: secrets replaced (or only flagged), its
// hash made after the replacement, and bytes, about what its events take.
// label: its title with secrets replaced, or its id; safe to show in either mode.
export type PreparedChat = { chat: ChatToImport; label: string; hash: string; prefixHash?: string; findings: Finding[]; bytes: number };

export type WriteOptions = { signal?: AbortSignal; onSlice?: (events: StoredEvent[]) => void };

function eventsFor(prepared: PreparedChat, plan: Exclude<Plan, { kind: "same" }>, batch: string): AppendInput[] {
  const { chat, hash } = prepared;
  if (plan.kind === "grown" || plan.kind === "unfinished") return messageEvents(chat, plan.thread, plan.from, hash);
  const thread = crypto.randomUUID();
  const title = plan.kind === "changed" ? `${chat.title ?? "Imported chat"} (changed since ${plan.since})` : chat.title;
  return [createdEvent({ ...chat, title }, thread, batch), ...messageEvents(chat, thread, 0, hash)];
}

function countRedacted(events: AppendInput[], findings: Finding[]): void {
  const counts = new Map<number, number>();
  for (const finding of findings) {
    if (!finding.replaced || finding.message === undefined) continue;
    counts.set(finding.message, (counts.get(finding.message) ?? 0) + 1);
  }
  for (const event of events) {
    if (event.type !== "import.message") continue;
    const data = event.data as EventData["import.message"];
    const count = counts.get(data.i);
    if (count !== undefined) data.redacted = count;
  }
}

// One import.parent when the chat's parent isn't what its record last said.
export function writeParent(deps: WriteDeps, thread: string, parent: string | undefined, known: string | undefined): void {
  if (parent === known) return;
  const data: EventData["import.parent"] = parent === undefined ? {} : { parent };
  const event = appendEvent(deps.db, deps.node, deps.clock, { thread, type: "import.parent", data });
  deps.bus?.publish({ type: "event", event });
}

// False when the signal stopped it between two slices: the record is then
// unfinished, invisible until the next run appends the rest (decision 5).
export async function writeChat(deps: WriteDeps, prepared: PreparedChat, plan: Plan, batch: string, options: WriteOptions = {}): Promise<boolean> {
  if (plan.kind === "same") return true;
  const events = eventsFor(prepared, plan, batch);
  countRedacted(events, prepared.findings);
  const slices = deps.slices ?? RUNNING_DESK;
  const now = deps.now ?? (() => performance.now());
  let next = 0;
  while (next < events.length) {
    if (options.signal?.aborted) return false;
    const most = deps.replyRunning?.() ? Math.min(WHILE_A_REPLY_RUNS, slices.events) : slices.events;
    const started = now();
    const stored: StoredEvent[] = [];
    const isFull = () => stored.length >= most || now() - started >= slices.ms;
    const slice = deps.db.transaction(() => {
      // appendEvent's own transaction nests here as a savepoint.
      while (next < events.length) {
        stored.push(appendEvent(deps.db, deps.node, deps.clock, events[next]!));
        next++;
        if (isFull()) break;
      }
    });
    slice.immediate();
    // A record's messages are cold: the browser loads them from a route when
    // the owner opens it, so the live socket never carries them (decision 6).
    for (const event of stored) if (event.type !== "import.message") deps.bus?.publish({ type: "event", event });
    deps.search?.catchUp();
    options.onSlice?.(stored);
    if (slices.yields) await new Promise((resolve) => setImmediate(resolve));
  }
  return true;
}
