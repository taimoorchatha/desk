// Redaction is the one exception to append-only history (docs/spec/m3.md, rule
// 4): a secret that leaked into a thread must leave the log, the UI and every
// later request. Each redacted event keeps the fields the API pairing needs, so
// the conversation stays valid; only the fields that carry text are blanked.
import type { Database } from "bun:sqlite";
import { branchOf, branchView } from "../branches/view.ts";
import { redactedContent, replyCalls, withoutCallInput } from "../llm/content.ts";
import { isBefore } from "../loop/order.ts";
import { peerRedactFields } from "../peers/seam.ts";
import type { DeskEvent, EventData, StoredEvent } from "../types.ts";
import { appendEvent, eventsOfTypes, quotesOf, threadEvents } from "./events.ts";

export const REDACTED = "[redacted]";
// The text fields of packages' events, by type; a dotted name reaches inside.
export const redactFields: Record<string, string[]> = {
  ...peerRedactFields,
  // desk's notes; a carried one copies another chat's conversation.
  "msg.system": ["text"],
  "import.message": ["text", "thinking"],
  "context.compacted": ["content", "instructions"],
  "context.prepared": ["content"],
  // The summary a continued chat started from; the new chat's note is its own event.
  "context.summarised": ["content", "instructions"],
  // Observational memory's notes may quote what the chat said.
  "om.observed": ["content"],
  "om.reflected": ["content"],
  // A saved memory's text, for Settings → Memory's Delete for good (docs/spec/memory.md, decision 9).
  "memory.saved": ["text"],
  "memory.edited": ["text"],
  // The step a needs_you call asked of the owner, in the model's words.
  "needs.you": ["next"],
};
export const redactableTypes = ["msg.user", "msg.assistant", "tool.started", "tool.ended", "thread.renamed", ...Object.keys(redactFields)];

// A continued chat's transcript note can't be blanked in part: a browser
// applying the rewrite doesn't hold the record the note was built from. So
// the whole note goes, and this tells the model, and the owner, why it's gone.
export const CONTINUATION_REDACTED = "[redacted: the copy of the imported conversation this chat continues was removed]";

type Reply = EventData["msg.assistant"];
type Started = EventData["tool.started"];
type Ended = EventData["tool.ended"];
type Asked = EventData["perm.asked"];

function redactedUser(data: EventData["msg.user"]): EventData["msg.user"] {
  const redacted: EventData["msg.user"] = { text: REDACTED, clientId: data.clientId };
  if (data.delivery) redacted.delivery = data.delivery;
  // `from` holds only a message id; without it a released message would
  // count as waiting again and show as the owner's own words.
  if (data.from) redacted.from = data.from;
  return redacted;
}

function redactedResult(data: Ended): Ended {
  const { executionId, callId, status, ms } = data;
  return { executionId, callId, status, output: REDACTED, ms };
}

function redactedStart(data: Started): Started {
  const { executionId, callId, name, kind } = data;
  return { executionId, callId, name, input: {}, title: REDACTED, kind };
}

function redactedReply(data: Reply): Reply {
  const content = redactedContent(data.content, REDACTED);
  const { executionId, provider, model, stopReason, usage } = data;
  const redacted: Reply = { executionId, model, content, stopReason, usage };
  if (provider !== undefined) redacted.provider = provider;
  return redacted;
}

// An ask's summary and its `asks` are the call's command or path; "network"
// names no input, so it stays.
function redactedAsk(data: Asked): Asked {
  const asks = data.asks.map((resource) => (resource === "network" ? resource : REDACTED));
  return { ...data, summary: REDACTED, asks };
}

// The match an "Always for this thread" answer wrote for a resource, escaped
// as alwaysRule in src/permissions/rules.ts escapes it.
function ruleMatchFor(resource: string): string {
  return resource.replace(/[\\*]/g, "\\$&");
}

// The transcript note a chat continued from an imported record starts with:
// its first msg.system (src/import/continue.ts, startChat).
function isContinuationNote(target: StoredEvent, events: StoredEvent[]): boolean {
  if (target.type !== "msg.system") return false;
  const created = events.find((event) => event.type === "thread.created");
  const continues = (created?.data as EventData["thread.created"] | undefined)?.continues;
  if (!continues) return false;
  return events.find((event) => event.type === "msg.system")?.id === target.id;
}

function callIdsOf(reply: Reply): Set<string> {
  return new Set(replyCalls(reply.content).map((call) => call.id));
}

// A result's display copies its call's input (a command, a file's new text), so
// it goes with the call. Its output stays: redacting a call is not redacting
// what it printed. display is UI-only, so the request pairing is unaffected.
function withoutDisplay(data: Ended): Ended {
  const { display, ...rest } = data;
  return rest;
}

// A field holding a reply's content (a summary) is rewritten as a redacted reply
// is: its text replaced, and a signed compaction block dropped, because the API
// rejects a block whose text was changed and the text is what leaked.
function blanked(data: unknown, fields: string[]): unknown {
  const copy = structuredClone(data) as Record<string, any>;
  for (const field of fields) {
    const path = field.split(".");
    const last = path.pop()!;
    const holder = path.reduce((object, key) => object?.[key], copy);
    if (typeof holder?.[last] === "string") holder[last] = REDACTED;
    if (Array.isArray(holder?.[last])) holder[last] = redactedContent(holder[last], REDACTED);
  }
  return copy;
}

// The new data for the target and for the events that hold the same tool call:
// a tool.started, its tool_use input in the assistant turn, its result's
// display, its ask and the rules copied from that ask go together. Browsers apply the same rewrites when event.redacted
// arrives, so what they show matches what a reconnecting browser is sent.
export function rewritesFor(target: StoredEvent, events: StoredEvent[]): Map<string, unknown> {
  const rewrites = new Map<string, unknown>();
  if (target.type === "msg.user") rewrites.set(target.id, redactedUser(target.data as EventData["msg.user"]));

  // An automatic title is the first line of the owner's first message.
  const firstOwnerMessage = events.find((event) => event.type === "msg.user" && !(event.data as EventData["msg.user"]).from);
  if (target.id === firstOwnerMessage?.id) {
    for (const event of events) {
      const isAutoTitle = event.type === "thread.renamed" && (event.data as EventData["thread.renamed"]).auto;
      if (isAutoTitle) rewrites.set(event.id, { title: REDACTED, auto: true });
    }
  }
  // The rename field starts from the current title, so the titles before this
  // one likely hold the same secret: they go too. Later titles stay.
  if (target.type === "thread.renamed") {
    for (const event of events) {
      if (event.type === "thread.renamed") rewrites.set(event.id, { ...(event.data as EventData["thread.renamed"]), title: REDACTED });
      if (event.id === target.id) break;
    }
  }
  if (target.type === "tool.ended") rewrites.set(target.id, redactedResult(target.data as Ended));
  const fields = redactFields[target.type];
  if (fields) rewrites.set(target.id, blanked(target.data, fields));
  if (isContinuationNote(target, events)) rewrites.set(target.id, { ...(target.data as object), text: CONTINUATION_REDACTED });

  // A compaction that applied a prepared summary holds a copy of its content,
  // and the prepared one has no place in the timeline: the two go together.
  for (const event of events) {
    const isSourceOfTarget = event.id === (target.data as { prepared?: string }).prepared;
    const isCopyOfTarget = (event.data as { prepared?: string }).prepared === target.id;
    const isPair = event.type.startsWith("context.") && (isSourceOfTarget || isCopyOfTarget);
    if (isPair) rewrites.set(event.id, blanked(event.data, redactFields[event.type] ?? []));
  }

  let redactedCalls = new Set<string>();
  if (target.type === "msg.assistant") {
    const reply = target.data as Reply;
    rewrites.set(target.id, redactedReply(reply));
    redactedCalls = callIdsOf(reply);
    for (const event of events) {
      const started = event.data as Started;
      const isItsCall = event.type === "tool.started" && redactedCalls.has(started.callId);
      if (isItsCall) rewrites.set(event.id, redactedStart(started));
    }
  }

  if (target.type === "tool.started") {
    const started = target.data as Started;
    rewrites.set(target.id, redactedStart(started));
    redactedCalls = new Set([started.callId]);
    const turn = events.find((event) => event.type === "msg.assistant" && callIdsOf(event.data as Reply).has(started.callId));
    if (turn) {
      const reply = turn.data as Reply;
      rewrites.set(turn.id, { ...reply, content: withoutCallInput(reply.content, started.callId) });
    }
  }

  // The tool runner quotes back arguments that weren't a JSON object (registry.ts
  // notAnObjectMessage), so such a call's result copies its input and goes with it.
  const quotedCalls = new Set<string>();
  for (const event of events) {
    const started = event.data as Started;
    const input = started.input as unknown;
    const isObject = typeof input === "object" && input !== null && !Array.isArray(input);
    if (event.type === "tool.started" && redactedCalls.has(started.callId) && !isObject) quotedCalls.add(started.callId);
  }
  for (const event of events) {
    const ended = event.data as Ended;
    const isItsResult = event.type === "tool.ended" && redactedCalls.has(ended.callId);
    if (!isItsResult) continue;
    rewrites.set(event.id, quotedCalls.has(ended.callId) ? redactedResult(ended) : withoutDisplay(ended));
  }

  // A needs_you call's step is a copy of its input, drawn on the chat's mark.
  for (const event of events) {
    const isItsNeed = event.type === "needs.you" && redactedCalls.has((event.data as EventData["needs.you"]).call ?? "");
    if (isItsNeed) rewrites.set(event.id, blanked(event.data, redactFields["needs.you"]!));
  }

  // The approval card shows the ask, and an "always" answer copied its
  // resources into thread rules. A blanked rule matches nothing the model
  // writes, so after a redaction that command is asked about again.
  const copiedMatches = new Set<string>();
  for (const event of events) {
    const asked = event.data as Asked;
    const isItsAsk = event.type === "perm.asked" && redactedCalls.has(asked.callId);
    if (!isItsAsk) continue;
    rewrites.set(event.id, redactedAsk(asked));
    const copied = asked.asks.filter((resource) => resource !== "network");
    for (const resource of copied) copiedMatches.add(ruleMatchFor(resource));
  }
  for (const event of events) {
    if (event.type !== "perm.rule") continue;
    const { rule } = event.data as EventData["perm.rule"];
    if (rule.match !== undefined && copiedMatches.has(rule.match)) rewrites.set(event.id, { rule: { ...rule, match: REDACTED } });
  }
  return rewrites;
}

function imageCount(type: string, data: unknown): number {
  if (type !== "tool.ended") return 0;
  return (data as Ended).images?.length ?? 0;
}

// Rewrites the stored data of the target and of the events that go with it.
// Returns how many images the rewritten results no longer hold.
function rewriteRows(db: Database, target: StoredEvent): number {
  const events = threadEvents(db, target.thread);
  const rewrites = rewritesFor(target, events);
  const update = db.query("UPDATE events SET raw = ? WHERE id = ?");
  let removedImages = 0;
  for (const event of events) {
    if (!rewrites.has(event.id)) continue;
    const { cursor, ...stored } = event;
    const data = rewrites.get(event.id);
    removedImages += imageCount(event.type, event.data) - imageCount(event.type, data);
    update.run(JSON.stringify({ ...stored, data }), event.id);
  }
  // The threads row holds the newest title, which may be the one just blanked.
  const newestRename = events.findLast((event) => event.type === "thread.renamed");
  if (newestRename && rewrites.has(newestRename.id)) {
    db.query("UPDATE threads SET title = ? WHERE id = ?").run(REDACTED, target.thread);
  }
  return removedImages;
}

// The pre-migration backup is a second copy of the log on disk. It gets the
// same rewrite and no event.redacted: nothing reads it until the owner restores
// it. It is never deleted, because it may be the only way back from a migration.
function redactBackup(db: Database, target: StoredEvent): void {
  const path = `${db.filename}.backup`;
  // Bun.file gives a missing file's size as 0, and a desk with no migration since has no backup.
  if (Bun.file(path).size === 0) return;
  // The browser loads this file too (rewritesFor) and can't import bun:sqlite,
  // so the class comes from the open connection.
  const Sqlite = db.constructor as typeof Database;
  let backup: Database | undefined;
  try {
    backup = new Sqlite(path, { readwrite: true, strict: true });
    backup.run("PRAGMA secure_delete = ON");
    // A first start backs up a desk with only its migrations table: no event to redact.
    const hasEvents = backup.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get();
    if (!hasEvents) return;
    const holdsTarget = backup.query("SELECT 1 FROM events WHERE id = ?").get(target.id);
    if (holdsTarget) backup.transaction(() => rewriteRows(backup!, target)).immediate();
  } catch (error) {
    console.warn(`desk: couldn't redact ${path}, which may still hold the redacted text: ${error}`);
  } finally {
    backup?.close();
  }
}

// The WAL still holds the frames the old text was written in until a
// checkpoint, and TRUNCATE empties the file. Another program reading desk.db
// (a DB browser, Litestream) blocks that, and waiting for it would freeze every
// tab for the whole busy_timeout, so the checkpoint doesn't wait.
function emptyWal(db: Database): boolean {
  const { timeout } = db.query("PRAGMA busy_timeout").get() as { timeout: number };
  db.run("PRAGMA busy_timeout = 0");
  const { busy } = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
  db.run(`PRAGMA busy_timeout = ${timeout}`);
  return busy === 0;
}

const WAL_RETRY_MS = 1000;
// One retry loop per connection, however many redactions were blocked.
const retryingWal = new WeakSet<Database>();

function retryEmptyingWal(db: Database): void {
  if (retryingWal.has(db)) return;
  retryingWal.add(db);
  const retry = () => {
    let emptied: boolean;
    try {
      emptied = emptyWal(db);
    } catch {
      // desk closed the connection meanwhile; nothing is left to retry with.
      return;
    }
    if (!emptied) {
      setTimeout(retry, WAL_RETRY_MS);
      return;
    }
    retryingWal.delete(db);
  };
  setTimeout(retry, WAL_RETRY_MS);
}

// A /btw about part of a message copied the quoted words into its first
// question (storeTopic in src/http/branches.ts), so that question goes with
// the message: redacted in its own thread, by its own event.redacted, which
// blanks it and its auto title in browsers as any redaction does.
function quotingQuestions(db: Database, target: StoredEvent): StoredEvent[] {
  const isQuotable = target.type === "msg.user" || target.type === "msg.assistant";
  return isQuotable ? quotesOf(db, target.id) : [];
}

// A chat started under another with carry holds a copy of that chat's
// conversation as it was then (src/children/carry.ts), so its note goes with
// any event that copy may hold: one its parent's view held when the note was
// written. A branch of a chat on an agent carries the part before its fork
// the same way (src/http/branches.ts): only what the branch inherited, which
// its own view holds, not the rest of its parent's. Blanked in its own
// thread, by its own event.redacted. Read only when redacting, never on the
// request path.
function carryingNotes(db: Database, target: StoredEvent): StoredEvent[] {
  // A view holds only events of its own chat, so only that chat's branches
  // and the children of its threads can have copied it.
  const sql = `SELECT id FROM threads WHERE parent IN (SELECT id FROM threads WHERE chat = (SELECT chat FROM threads WHERE id = ?1))
    OR (branch_from IS NOT NULL AND chat = (SELECT chat FROM threads WHERE id = ?1))`;
  const children = db.query<{ id: string }, [string]>(sql).all(target.thread);
  const notes: StoredEvent[] = [];
  for (const child of children) {
    const own = threadEvents(db, child.id);
    const note = own.find((event) => event.type === "msg.system" && (event.data as EventData["msg.system"]).carried);
    if (!note || !isBefore(target, note)) continue;
    const { text, carried } = note.data as EventData["msg.system"];
    if (text === REDACTED) continue;
    const copiedFrom = branchOf(own) ? child.id : carried!.thread;
    const isCopied = branchView((id) => threadEvents(db, id), copiedFrom).some((event) => event.id === target.id);
    if (isCopied) notes.push(note);
  }
  return notes;
}

type ContinuedChat = { thread: string; through: string | null; from: string | null; summary: string | null };

// Whether a chat's transcript may hold the target: it carries the record's
// messages from `from` (the first, when absent) through `through`. A chat
// made before `from` was recorded has none, and an id this log doesn't hold
// proves nothing, so either way the note counts as holding it.
function mayHold(chat: ContinuedChat, target: StoredEvent): boolean {
  const isAfterCopy = chat.through !== null && isBefore(JSON.parse(chat.through) as DeskEvent, target);
  const isBeforeCopy = chat.from !== null && isBefore(target, JSON.parse(chat.from) as DeskEvent);
  return !isAfterCopy && !isBeforeCopy;
}

// A chat continued from an imported record carries a transcript of the
// record's messages (src/import/continue.ts), and so does a summary chat of
// it. A "summary" note also holds its summary, which may quote anything its
// summary chat's transcript held.
function chatsCopyingMessage(db: Database, target: StoredEvent): string[] {
  const sql = `SELECT c.thread AS thread, t.raw AS through, f.raw AS "from",
      json_extract(c.raw, '$.data.continues.summary') AS summary FROM events c
      LEFT JOIN events t ON t.id = json_extract(c.raw, '$.data.continues.through')
      LEFT JOIN events f ON f.id = json_extract(c.raw, '$.data.continues.from')
    WHERE c.type = 'thread.created' AND json_extract(c.raw, '$.data.continues.record') = ?`;
  const chats = db.query<ContinuedChat, [string]>(sql).all(target.thread);
  const summaryMayHold = (chat: ContinuedChat) => {
    if (chat.summary === null) return false;
    const summaryChat = chats.find((each) => each.thread === chat.summary);
    return summaryChat === undefined || mayHold(summaryChat, target);
  };
  return chats.filter((chat) => mayHold(chat, target) || summaryMayHold(chat)).map((chat) => chat.thread);
}

// A "summary" continuation's note copies its summary chat's newest reply
// (finishedSummary in src/import/continue.ts), so a chat continued from that
// summary after the reply was stored may hold it.
function chatsCopyingSummary(db: Database, target: StoredEvent): string[] {
  const sql = "SELECT raw FROM events WHERE type = 'thread.created' AND json_extract(raw, '$.data.continues.summary') = ?";
  const created = db.query<{ raw: string }, [string]>(sql).all(target.thread).map((row) => JSON.parse(row.raw) as DeskEvent);
  return created.filter((event) => isBefore(target, event)).map((event) => event.thread);
}

// The transcript notes of the continued chats that copied the target: an
// imported message, or a summary chat's reply. Each is blanked whole in its
// own thread, by its own event.redacted. Read only when redacting, never on
// the request path.
function continuingNotes(db: Database, target: StoredEvent): StoredEvent[] {
  let chats: string[] = [];
  if (target.type === "import.message") chats = chatsCopyingMessage(db, target);
  if (target.type === "msg.assistant") chats = chatsCopyingSummary(db, target);
  const notes: StoredEvent[] = [];
  for (const chat of chats) {
    const [note] = eventsOfTypes(db, ["msg.system"], chat);
    if (!note || (note.data as EventData["msg.system"]).text === CONTINUATION_REDACTED) continue;
    notes.push(note);
  }
  return notes;
}

// The events in other threads that copied the target's text, each redacted
// with it: side questions that quoted it, carried notes and continued
// chats' transcript notes. The redact route checks their threads are idle.
export function copiesOf(db: Database, target: StoredEvent): StoredEvent[] {
  return [...quotingQuestions(db, target), ...carryingNotes(db, target), ...continuingNotes(db, target)];
}

// Rewrites the target's stored data (and its tool call's partner) in the same
// transaction as the event.redacted appends, which it returns: the target's
// first, then one per copy. Then no copy of the old text stays on disk.
// copies: the list the caller checked, so the check and the write agree.
export function redact(
  db: Database,
  node: string,
  clock: { tick(): string },
  target: StoredEvent,
  reason: string,
  copies = copiesOf(db, target),
): StoredEvent[] {
  const targets = [target, ...copies];
  // Only here, not in rewriteRows: the pre-migration backup predates thread_images.
  const lowerCount = "UPDATE thread_images SET count = count - ? WHERE chat = (SELECT chat FROM threads WHERE id = ?)";
  const write = db.transaction(() =>
    targets.map((each) => {
      const removedImages = rewriteRows(db, each);
      if (removedImages > 0) db.query(lowerCount).run(removedImages, each.thread);
      const data: EventData["event.redacted"] = { target: each.id, reason };
      return appendEvent(db, node, clock, { thread: each.thread, type: "event.redacted", data });
    }),
  );
  const redactions = write.immediate();
  if (!emptyWal(db)) {
    console.warn(`desk: ${db.filename}-wal still holds the redacted text, because another program has the database open; desk retries until it closes`);
    retryEmptyingWal(db);
  }
  for (const each of targets) redactBackup(db, each);
  return redactions;
}
