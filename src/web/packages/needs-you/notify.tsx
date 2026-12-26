// Browser notifications (issue #140), for two things only: a chat that needs
// the owner, and a chat under another that finished with the worker's
// "notify" (docs/spec/child-chats.md, decision 13). desk asks the browser's
// permission once, the first time a chat needs the owner while desk's tab is
// hidden, never when a page loads; after a refusal it never asks again, and
// Settings says how to allow it in the browser. Each chat has one
// notification, replaced by its next and closed once the chat no longer
// needs the owner. A chat alerts once per absence: until the owner is back,
// its later needs only replace a notification still open, so a model or an
// agent can't page the owner over and over. The switch and the "asked" mark belong to this browser,
// as its permission does, so they live in localStorage, not in desk's settings.
import { useEffect, useState } from "react";
import type { StoredEvent } from "../../../types.ts";
import type { StatusItemProps } from "../../slots.tsx";
import { threadLabel } from "../../store.ts";
import { isNotify, type Triaged } from "../children/finished.tsx";
import { SettingRow } from "../settings/row.tsx";
import { needOf } from "./need.ts";

const OFF_KEY = "desk.notify.off";
const ASKED_KEY = "desk.notify.asked";

type Permission = NotificationPermission | "unsupported";

function permissionNow(): Permission {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

function isSwitchedOff(): boolean {
  return localStorage.getItem(OFF_KEY) === "1";
}

// The owner is elsewhere: on another tab, or in a window over this one.
function isAway(): boolean {
  return document.hidden || !document.hasFocus();
}

// Draws nothing. It watches each chat's event list, compared by identity, so
// a change costs one look per chat rather than a scan of the log, and acts
// only on what arrives live, never on what a page load replays. The store
// tells its listeners once per animation frame, and a hidden tab runs no
// frames, so a timer looks too: the owner is elsewhere exactly when a
// notification is wanted. A hidden tab still runs timers, if slower.
export function NeedsYouNotifier({ store }: StatusItemProps) {
  useEffect(() => {
    const lists = new Map<string, StoredEvent[]>();
    // Per chat: the event that opened what it needs now, and that need's notification.
    const opened = new Map<string, string>();
    const shown = new Map<string, Notification>();
    // The chats that have alerted since the owner was last here.
    const alerted = new Set<string>();
    let isReady = false;

    // isNeed: a chat needs the owner, the one time desk may ask the browser,
    // and a notification that closes once the need is gone.
    async function tell(thread: string, title: string, body: string, isNeed: boolean) {
      let permission = permissionNow();
      const isFirstAsk = isNeed && permission === "default" && document.hidden && localStorage.getItem(ASKED_KEY) !== "1";
      if (isFirstAsk) {
        localStorage.setItem(ASKED_KEY, "1");
        permission = await Notification.requestPermission();
      }
      const canShow = permission === "granted" && !isSwitchedOff() && isAway();
      if (!canShow) return;
      // A replaced notification that is still open makes no new alert; one closed would.
      const isRepeatAlert = isNeed && alerted.has(thread) && !shown.has(thread);
      if (isRepeatAlert) return;
      // The same tag replaces this chat's last notification, in every tab.
      const notification = new Notification(title, { body, tag: `desk-${thread}` });
      notification.onclick = () => {
        window.focus();
        location.hash = `#t-${thread}`;
        notification.close();
      };
      if (!isNeed) return;
      alerted.add(thread);
      shown.set(thread, notification);
      // Dismissed by the owner, it is gone too, so the next need would be a fresh alert.
      notification.onclose = () => {
        if (shown.get(thread) === notification) shown.delete(thread);
      };
    }

    function check() {
      const state = store.get();
      if (!state.synced) return;
      if (alerted.size > 0 && !isAway()) alerted.clear();
      for (const [thread, list] of state.events) {
        const before = lists.get(thread);
        if (before === list) continue;
        lists.set(thread, list);
        const need = needOf(list);
        const isNewNeed = need !== null && need.event !== opened.get(thread);
        if (need) opened.set(thread, need.event);
        else opened.delete(thread);
        if (!isReady) continue;
        const label = threadLabel(state, thread) ?? thread;
        if (need && isNewNeed) void tell(thread, `${label} needs you`, need.next, true);
        if (!need) {
          shown.get(thread)?.close();
          shown.delete(thread);
        }
        for (const event of list.slice(before?.length ?? 0)) {
          if (!isNotify(event)) continue;
          const triaged = event.data as Triaged;
          const title = `${threadLabel(state, triaged.child) ?? triaged.child} finished`;
          void tell(triaged.child, triaged.reason ? `${title} — ${triaged.reason}` : title, "", false);
        }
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

export function NotificationsSection() {
  const [permission, setPermission] = useState(permissionNow);
  const [isOff, setOff] = useState(() => permission !== "unsupported" && isSwitchedOff());
  if (permission === "unsupported") {
    return (
      <section className="settings-section">
        <h2>Notifications</h2>
        <p className="notice">This browser can't show notifications.</p>
      </section>
    );
  }
  // Turning it on is the owner asking, so a browser that hasn't been asked is asked now.
  async function choose(on: boolean) {
    if (!on) {
      localStorage.setItem(OFF_KEY, "1");
      return setOff(true);
    }
    localStorage.removeItem(OFF_KEY);
    setOff(false);
    if (permission !== "default") return;
    localStorage.setItem(ASKED_KEY, "1");
    setPermission(await Notification.requestPermission());
  }
  const isOn = permission === "granted" && !isOff;
  return (
    <section className="settings-section">
      <h2>Notifications</h2>
      <SettingRow label="Notify me in the browser" help="When a chat needs you, or a chat under another finishes and desk's worker says you should know, while desk is in the background. One notification per chat, replaced by its next.">
        <input type="checkbox" checked={isOn} disabled={permission === "denied"} onChange={(event) => void choose(event.target.checked)} />
      </SettingRow>
      {permission === "denied" && (
        <p className="notice">
          The browser blocks notifications for this page, so desk won't ask again. To turn them back on, allow notifications for this site in the browser's site settings (the icon at the left of the address bar), then reload desk.
        </p>
      )}
    </section>
  );
}
