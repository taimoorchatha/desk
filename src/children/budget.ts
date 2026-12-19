// The token budget a chat started under another may spend, its own children
// included (docs/spec/child-chats.md, decision 7). A watcher on the bus stops
// the chat once it is spent, at most one step late, with no change to the
// reply loop. Once the owner writes in the chat, it is theirs: no budget.
import type { Database } from "bun:sqlite";
import { eventsOfTypes } from "../store/events.ts";
import { ancestors, descendants } from "../store/lineage.ts";
import type { ChildOf, EventData } from "../types.ts";
import type { ChildrenDeps } from "./create.ts";

// The start of the note, which the report reads to say why the chat stopped.
export const BUDGET_NOTE = "desk stopped this chat: it used the";

export const thousands = (tokens: number) => (tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens));

// Taken over (decision 8): the owner has written in the chat. Desk's own
// messages, a task or another chat's, always carry `from`.
export function isTakenOver(db: Database, thread: string): boolean {
  const sql = "SELECT 1 AS found FROM events WHERE type = 'msg.user' AND thread = ? AND json_extract(raw, '$.data.from') IS NULL LIMIT 1";
  return db.query<{ found: number }, [string]>(sql).get(thread) !== null;
}

// The chats that spend from a chat's budget: it and every chat under it, less
// those the owner took over and what is under them, which the owner spends.
function spenders(db: Database, thread: string): string[] {
  const below = descendants(db, thread);
  const takenOver = below.filter((id) => isTakenOver(db, id));
  const owners = new Set(takenOver.flatMap((id) => [id, ...descendants(db, id)]));
  return [thread, ...below.filter((id) => !owners.has(id))];
}

// The tokens a chat's spenders used, counted as YOLO's cap counts them, from
// the daily usage rows: no event is read.
export function spentBy(db: Database, thread: string): number {
  const threads = spenders(db, thread);
  const marks = threads.map(() => "?").join(", ");
  const sql = `SELECT COALESCE(SUM(input + output + cache_write + (cache_read + 9) / 10), 0) AS spent FROM usage_daily WHERE thread IN (${marks})`;
  return db.query<{ spent: number }, string[]>(sql).get(...threads)!.spent;
}

// A chat's link to its parent, when a budget pinned there still applies.
function budgeted(db: Database, thread: string): (ChildOf & { budget: number }) | undefined {
  const created = eventsOfTypes(db, ["thread.created"], thread)[0]?.data as EventData["thread.created"] | undefined;
  const link = created?.parent;
  if (link?.budget === undefined || isTakenOver(db, thread)) return undefined;
  return { ...link, budget: link.budget };
}

// What a budgeted chat has left to give a chat it starts; undefined when it has no budget.
export function budgetLeft(db: Database, thread: string): number | undefined {
  const link = budgeted(db, thread);
  return link ? Math.max(0, link.budget - spentBy(db, thread)) : undefined;
}

export function watchBudgets(deps: ChildrenDeps): () => void {
  // Chats being stopped now, so replies from several of their children write one note.
  const stopping = new Set<string>();

  // A reply in a chat spends from its own budget and from each one above it.
  function check(thread: string) {
    for (const chat of [thread, ...ancestors(deps.db, thread)]) {
      const link = budgeted(deps.db, chat);
      if (!link || stopping.has(chat) || spentBy(deps.db, chat) < link.budget) continue;
      const running = spenders(deps.db, chat).filter((each) => deps.replies.isRunning(each));
      if (running.length === 0) continue;
      stopping.add(chat);
      // The note goes only in a chat desk stops: this one, or when it is idle,
      // each running chat under it. Written before the stop, so a report made
      // when the chat goes idle finds it.
      const budget = `${thousands(link.budget)}-token budget chat ${link.thread} gave`;
      const goOn = "Send a message to go on; what you ask for yourself isn't counted.";
      const noted = running.includes(chat) ? [chat] : running;
      for (const each of noted) {
        const text = each === chat ? `${BUDGET_NOTE} ${budget} it. ${goOn}` : `${BUDGET_NOTE} last of the ${budget} chat ${chat}, which this chat works under. ${goOn}`;
        deps.append({ thread: each, type: "msg.system", data: { text, shown: true } });
      }
      void Promise.all(running.map((each) => deps.replies.stop(each))).finally(() => stopping.delete(chat));
    }
  }

  // Off the append that published the reply: the check reads the usage rows.
  return deps.bus.subscribe((frame) => {
    const isReply = frame.type === "event" && frame.event.type === "msg.assistant";
    if (isReply) later(() => check(frame.event.thread));
  });
}

// A check run on the next tick has no caller to throw to: an error there,
// such as the database closing at shutdown, is logged, never left to crash desk.
export function later(work: () => void): void {
  setTimeout(() => {
    try {
      work();
    } catch (err) {
      console.error("desk: a child-chat check failed", err);
    }
  }, 0);
}
