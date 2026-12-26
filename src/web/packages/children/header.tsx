// The chat header's lines for chats under chats (docs/spec/child-chats.md,
// decision 11): a child says "↳ under <parent>" and, while it is on a model's
// budget, how much is spent; a chat with chats under it says "↳ 3 chats", which
// lists them, with the choice of what happens when one finishes, and "Needs
// you (N)" while any of them needs the owner, which lists only those.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { EventData, StoredEvent, ThreadSummary } from "../../../types.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { billedCall } from "../../../store/billed.ts";
import { threadLabel, useStore, type Store } from "../../store.ts";
import { NeedsYouNext } from "../needs-you/mark.tsx";
import { needOf } from "../needs-you/need.ts";
import { chatsWord } from "./tree.ts";
import { WhenDone } from "./when-done.tsx";

export const thousands = (tokens: number) => (tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens));

// Desk's own messages, a task or another chat's, always carry `from`, so a
// message without it is the owner writing in the chat.
const isOwnersMessage = (event: StoredEvent) => event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;

// Tokens counted as the server's budget counts them: a cache read costs a tenth.
// Remembered per event list, which is a new array whenever the chat gains an event.
const spentByEvents = new WeakMap<StoredEvent[], number>();
function spentIn(events: StoredEvent[]): number {
  const known = spentByEvents.get(events);
  if (known !== undefined) return known;
  let spent = 0;
  for (const event of events) {
    // Desk's own compaction calls are billed too, and the server's budget counts them.
    const call = billedCall(event);
    if (!call) continue;
    const { input, output, cacheWrite, cacheRead } = call.usage;
    spent += input + output + cacheWrite + Math.floor((cacheRead + 9) / 10);
  }
  spentByEvents.set(events, spent);
  return spent;
}

// The chat and every chat under it that the owner hasn't taken over.
function budgetSpent(store: Store, thread: string): number {
  const { events, threads } = store.get();
  const mine = events.get(thread) ?? [];
  if (mine.some(isOwnersMessage)) return 0;
  const kids = [...threads.values()].filter((each) => each.parent === thread);
  return spentIn(mine) + kids.reduce((total, kid) => total + budgetSpent(store, kid.id), 0);
}

// Shown until the owner writes in the chat: from then on it is theirs.
function budgetText(store: Store, thread: string): string | null {
  const events = store.get().events.get(thread) ?? [];
  const created = events.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  const budget = created?.parent?.budget;
  if (budget === undefined || events.some(isOwnersMessage)) return null;
  return `budget ${thousands(budgetSpent(store, thread))} of ${thousands(budget)}`;
}

// need: the next step of what the chat needs from the owner (needs-you/need.ts).
type Kid = { id: string; label: string; running: boolean; need: string | null };
type Lines = { parent?: { id: string; label: string }; budget: string | null; kids: Kid[] };

function linesOf(store: Store, thread: string): Lines {
  const { threads } = store.get();
  const summary = threads.get(thread);
  const parent = summary?.parent ? threads.get(summary.parent) : undefined;
  const isListed = (each: ThreadSummary) => each.parent === thread && each.childBy !== "workflow" && !each.archived;
  const kids = [...threads.values()].filter(isListed).map((kid) => ({ id: kid.id, label: threadLabel(store.get(), kid.id) ?? kid.id, running: kid.running, need: needOf(store.get().events.get(kid.id))?.next ?? null }));
  return {
    parent: parent && { id: parent.id, label: threadLabel(store.get(), parent.id) ?? parent.id },
    budget: parent ? budgetText(store, thread) : null,
    kids,
  };
}

export function ChildHeader({ thread }: ChatHeaderProps) {
  const store = useStore();
  const [isListed, setListed] = useState(false);
  const [isNeedsOnly, setNeedsOnly] = useState(false);
  // A string, so another chat's events don't re-render every header.
  const snapshot = () => JSON.stringify(linesOf(store, thread));
  const { parent, budget, kids }: Lines = JSON.parse(useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot));
  // The filter turns itself off once no chat under this one needs the owner,
  // so a later need doesn't narrow the list again without a click.
  const needing = kids.filter((kid) => kid.need !== null);
  const isNothingNeeding = needing.length === 0;
  useEffect(() => {
    if (isNothingNeeding) setNeedsOnly(false);
  }, [isNothingNeeding]);
  if (!parent && kids.length === 0) return null;
  const showsNeedsOnly = isNeedsOnly && needing.length > 0;
  const shownKids = showsNeedsOnly ? needing : kids;

  return (
    <div className="child-header">
      {parent && (
        <span>
          ↳ under <a href={`#t-${parent.id}`}>{parent.label}</a>
          {budget && <span> · {budget}</span>}
        </span>
      )}
      {needing.length > 0 && (
        <button className="link child-needs-filter" aria-pressed={showsNeedsOnly} onClick={() => setNeedsOnly(!showsNeedsOnly)}>
          Needs you ({needing.length})
        </button>
      )}
      {kids.length > 0 && (
        <button className="link" aria-expanded={isListed} onClick={() => setListed(!isListed)}>
          ↳ {chatsWord(kids.length)}
        </button>
      )}
      {kids.length > 0 && <WhenDone thread={thread} />}
      {(isListed || showsNeedsOnly) && (
        <ul className="child-list">
          {shownKids.map((kid) => (
            <li key={kid.id}>
              <a href={`#t-${kid.id}`}>{kid.label}</a>
              {kid.running && <span>replying</span>}
              {kid.need !== null && <NeedsYouNext next={kid.need} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
