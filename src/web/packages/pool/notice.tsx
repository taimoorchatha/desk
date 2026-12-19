// Once, after the machine has been strained for 3 minutes: why, and which chats
// use the most cores (docs/spec/pool.md, "The notice"). Text only, never HTML.
// Pause new builds and Lower slots wait for the queue, which v0.1 doesn't have.
import { useEffect, useReducer } from "react";
import type { PoolState } from "../../../types.ts";
import type { StatusItemProps } from "../../slots.tsx";
import { type Store, usePool } from "../../store.ts";
import "./pool.css";

export const NOTICE_AFTER_MS = 3 * 60 * 1000;
// A flapping signal starts new spells, so a dismissal also quiets the notice for an hour.
export const NOTICE_QUIET_AFTER_DISMISS_MS = 60 * 60 * 1000;
// Matches the app's hash router, which takes "#name" and not "#/name".
export const SEE_CHATS_HREF = "#activity";
const CHATS_NAMED = 3;
const MIN_CORES_TO_NAME = 0.1;

type BusyChat = { title: string; cores: number };

// Cores are summed per chat in tenths, as the chat's mark does, so branches count toward their chat.
export function busiestChats(store: Store, pool: PoolState): BusyChat[] {
  const { threads } = store.get();
  const tenthsByChat = new Map<string, number>();
  for (const [thread, cores] of Object.entries(pool.cores)) {
    const chat = threads.get(thread)?.chat ?? thread;
    tenthsByChat.set(chat, (tenthsByChat.get(chat) ?? 0) + Math.round(cores * 10));
  }
  return [...tenthsByChat.entries()]
    .filter(([, tenths]) => tenths / 10 >= MIN_CORES_TO_NAME)
    .sort((a, b) => b[1] - a[1])
    .slice(0, CHATS_NAMED)
    .map(([chat, tenths]) => ({ title: threads.get(chat)?.title ?? chat, cores: Math.ceil(tenths / 10) }));
}

const coresText = (cores: number) => `${cores} ${cores === 1 ? "core" : "cores"}`;

export function noticeText(pool: PoolState, chats: BusyChat[]): string {
  const why = pool.reason === "" ? "" : ` (${pool.reason})`;
  const intro = `This machine has been strained for 3 minutes${why}.`;
  if (chats.length === 0) return intro;
  const busiest = chats.map((chat) => `${chat.title}, ${coresText(chat.cores)}`).join("; ");
  return `${intro} Using the most cores: ${busiest}.`;
}

// Kept per store, outside the component: the status banner is remounted whenever
// a page opens or closes, and a remount must not restart the 3 minutes or forget
// a dismissal.
type Spell = { strainedSince: number | null; dismissedThisSpell: boolean; lastDismissedAt: number | null };
const spells = new WeakMap<Store, Spell>();

function spellOf(store: Store): Spell {
  let spell = spells.get(store);
  if (!spell) {
    spell = { strainedSince: null, dismissedThisSpell: false, lastDismissedAt: null };
    spells.set(store, spell);
  }
  return spell;
}

export function PoolNotice({ store }: StatusItemProps) {
  const pool = usePool(store);
  const strained = pool?.strain === "strained";
  const spell = spellOf(store);
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  // Depends only on whether the machine is strained, so a new reason mid-spell doesn't restart the 3 minutes.
  useEffect(() => {
    if (!strained) {
      spell.strainedSince = null;
      spell.dismissedThisSpell = false;
      return;
    }
    spell.strainedSince ??= Date.now();
    const wait = Math.max(0, spell.strainedSince + NOTICE_AFTER_MS - Date.now());
    const timer = setTimeout(redraw, wait);
    return () => clearTimeout(timer);
  }, [strained]);

  if (!pool || !strained || spell.strainedSince === null) return null;
  const strainedLongEnough = Date.now() - spell.strainedSince >= NOTICE_AFTER_MS;
  const dismissedLastHour = spell.lastDismissedAt !== null && Date.now() - spell.lastDismissedAt < NOTICE_QUIET_AFTER_DISMISS_MS;
  if (!strainedLongEnough || spell.dismissedThisSpell || dismissedLastHour) return null;

  const dismiss = () => {
    spell.dismissedThisSpell = true;
    spell.lastDismissedAt = Date.now();
    redraw();
  };
  return (
    <div className="banner" role="status">
      {noticeText(pool, busiestChats(store, pool))}{" "}
      <a href={SEE_CHATS_HREF}>See chats</a>{" "}
      <button className="link" onClick={dismiss}>Dismiss</button>
    </div>
  );
}
