// A chat's own choice about automatic compaction (docs/spec/compaction.md,
// decision 17): what the header, the meter's menu and the new-chat panel read
// and write. settings.json's compaction.auto is every chat's default; the
// chat's newest compaction.chat_set with an auto wins over it.
import { useEffect, useState } from "react";
import { CHAT_SET, type ChatSet } from "../../../compaction/chat.ts";
import { threadOrder } from "../../../loop/order.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useStore, useView } from "../../store.ts";

// undefined: the chat never chose, so settings.json's default applies.
export function ownAuto(events: StoredEvent[]): boolean | undefined {
  const isAutoChoice = (event: StoredEvent) => event.type === CHAT_SET && (event.data as ChatSet).auto !== undefined;
  const newest = threadOrder(events).findLast(isAutoChoice);
  return (newest?.data as ChatSet | undefined)?.auto;
}

// settings.json's default, on unless the file says false. Null when desk
// can't be read, so nothing claims the setting is off.
async function settingsAuto(): Promise<boolean | null> {
  const res = await deskFetch("/api/settings").catch(() => null);
  if (res === null || !res.ok) return null;
  const body = await res.json().catch(() => null);
  return body?.file?.compaction?.auto !== false;
}

// null until it is known. A view with no thread.created is still loading (the
// first replay arrives whole), so it says nothing and reads no settings: the
// chat may have chosen, and settings.json is only the answer when it never did.
export function useAutoCompaction(thread: string, events: StoredEvent[]): boolean | null {
  const isLoaded = events.some((event) => event.type === "thread.created");
  const own = ownAuto(events);
  const [fallback, setFallback] = useState<boolean | null>(null);
  useEffect(() => {
    if (!isLoaded || own !== undefined) return;
    let isCurrent = true;
    void settingsAuto().then((value) => isCurrent && setFallback(value));
    return () => {
      isCurrent = false;
    };
  }, [thread, isLoaded, own === undefined]);
  if (!isLoaded) return null;
  return own ?? fallback;
}

export function setAutoCompaction(thread: string, auto: boolean): Promise<unknown> {
  return postJson(`/api/threads/${thread}/compaction`, { auto });
}

function isRecordOrSide(events: StoredEvent[]): boolean {
  const created = events.find((event) => event.type === "thread.created");
  const kind = (created?.data as EventData["thread.created"] | undefined)?.kind;
  return kind === "btw" || kind === "imported";
}

// Said while it is off, so a chat that will fail at its window is never a surprise.
export function AutoCompactionHeader({ thread }: ChatHeaderProps) {
  const events = useView(useStore(), thread);
  const auto = useAutoCompaction(thread, events);
  if (auto !== false || isRecordOrSide(events)) return null;
  return (
    <div className="peer-header">
      <span>auto-compaction off</span>
    </div>
  );
}

// The meter menu's switch. It writes only; the menu shows the new value when
// desk's compaction.chat_set event reaches the page.
export function AutoCompactionSwitch({ thread }: { thread: string }) {
  const auto = useAutoCompaction(thread, useView(useStore(), thread));
  const [error, setError] = useState<string | null>(null);
  if (auto === null) return null;
  async function flip() {
    setError(null);
    try {
      await setAutoCompaction(thread, !auto);
    } catch (err) {
      setError(String(err));
    }
  }
  return (
    <>
      <button role="menuitemcheckbox" aria-checked={auto} onClick={() => void flip()}>Automatic compaction for this chat: {auto ? "on" : "off"}</button>
      {error && <p className="error">{error}</p>}
    </>
  );
}

// The new-chat panel's checkbox. `chosen` is undefined until the owner flips
// it, which leaves the chat on settings.json's default and writes nothing.
type NewChatProps = { chosen: boolean | undefined; onChange: (chosen: boolean | undefined) => void };

export function CompactAutomatically({ chosen, onChange }: NewChatProps) {
  const [fallback, setFallback] = useState<boolean | null>(null);
  useEffect(() => {
    void settingsAuto().then(setFallback);
  }, []);
  if (fallback === null) return null;
  const checked = chosen ?? fallback;
  return (
    <label className="nt-compact">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked === fallback ? undefined : e.target.checked)} /> Compact automatically
    </label>
  );
}
