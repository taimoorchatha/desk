// "Notify me in the browser" (docs/spec/child-chats.md, decision 13): off
// until the owner turns it on in Settings, which is the only time the browser
// is asked for its permission. While on, a triage that says "notify" shows a
// browser notification with the chat's title and the worker's reason. The
// switch belongs to this browser, as its permission does, so it lives in
// localStorage rather than in desk's settings.
import { useEffect, useState } from "react";
import type { StoredEvent } from "../../../types.ts";
import type { StatusItemProps } from "../../slots.tsx";
import { threadLabel, type ClientState } from "../../store.ts";
import { SettingRow } from "../settings/row.tsx";
import { isNotify, type Triaged } from "./finished.tsx";

const NOTIFY_KEY = "desk.children.notify";

function isSwitchedOn(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(NOTIFY_KEY) === "on";
}

function canNotify(): boolean {
  return isSwitchedOn() && typeof Notification !== "undefined" && Notification.permission === "granted";
}

export function NotifySwitch() {
  const [isOn, setOn] = useState(canNotify);
  const [note, setNote] = useState<string | null>(null);

  async function choose(on: boolean) {
    setNote(null);
    if (!on) {
      localStorage.removeItem(NOTIFY_KEY);
      return setOn(false);
    }
    if (typeof Notification === "undefined") return setNote("This browser can't show notifications.");
    const answer = await Notification.requestPermission();
    if (answer !== "granted") return setNote("The browser didn't allow notifications, so this stays off. Allow them in the browser's settings for this page, then turn it on again.");
    localStorage.setItem(NOTIFY_KEY, "on");
    setOn(true);
  }

  return (
    <section className="settings-section">
      <h2>Chats under chats</h2>
      <SettingRow label="Notify me in the browser" help={`When a chat a model started finishes and desk's worker says you should know, this browser shows a notification with the chat's title and why. "↳ finished" shows in the list either way.`}>
        <input type="checkbox" checked={isOn} onChange={(event) => void choose(event.target.checked)} />
      </SettingRow>
      {note && <p className="notice">{note}</p>}
    </section>
  );
}

function show(state: ClientState, event: StoredEvent) {
  const triaged = event.data as Triaged;
  const title = threadLabel(state, triaged.child) ?? triaged.child;
  // Tagged with the event, so desk open in several tabs shows one notification.
  new Notification(triaged.reason ? `${title} finished — ${triaged.reason}` : `${title} finished`, { tag: event.id });
}

// Draws nothing. It watches each chat's events for a "notify" that arrives
// live, never one replayed when the page loads, and compares event lists by
// identity, so a change costs one look per chat rather than a scan of the log.
// The store tells its listeners once per animation frame, and a hidden tab
// runs no frames, so a timer looks too: the owner is elsewhere exactly when
// the notification is wanted. A hidden tab still runs timers, if slower.
export function FinishNotifier({ store }: StatusItemProps) {
  useEffect(() => {
    const lists = new Map<string, StoredEvent[]>();
    let isReady = false;
    function check() {
      const state = store.get();
      if (!state.synced) return;
      for (const [thread, list] of state.events) {
        const before = lists.get(thread);
        if (before === list) continue;
        lists.set(thread, list);
        if (!isReady || !canNotify()) continue;
        for (const event of list.slice(before?.length ?? 0)) if (isNotify(event)) show(state, event);
      }
      isReady = true;
    }
    check();
    const unsubscribe = store.subscribe("threads", check);
    const timer = setInterval(check, 1000);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [store]);
  return null;
}
