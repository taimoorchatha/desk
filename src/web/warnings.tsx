// Warning banners the owner can put away (issue #105). A hidden warning only
// changes what is shown, never the setting behind it, and it never vanishes:
// it shrinks to a mark in the status bar, and a click on the mark brings the
// banner back. The hide is kept per browser, for the warning and the state it
// was in when hidden. Once the state differs, such as another guard rail
// loosened or a desk restarted unsandboxed, the banner shows again.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { deskFetch } from "./api.ts";
import { useLostAt, useStore } from "./store.ts";
import "./warnings.css";

const STORAGE_KEY = "desk.hiddenWarnings";

// warning -> the state it was in when the owner hid it.
type Hidden = Record<string, string>;

let hidden: Hidden | null = null;
const listeners = new Set<() => void>();

// Where the hides are really kept, which another tab may have changed since
// this one read them. Without a readable store (tests, a blocked browser) the
// hides this page made are all there is.
function readStored(): Hidden {
  if (typeof localStorage === "undefined") return hidden ?? {};
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    const entries = Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string");
    return Object.fromEntries(entries);
  } catch {
    return hidden ?? {};
  }
}

function change(next: Hidden): void {
  hidden = next;
  // A full or blocked store only means the hide isn't remembered past this page.
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }
  for (const listener of listeners) listener();
}

function current(): Hidden {
  hidden ??= readStored();
  return hidden;
}

export function isHidden(warning: string, state: string): boolean {
  return current()[warning] === state;
}

export function hideWarning(warning: string, state: string): void {
  // From the store, not the cached copy: another tab may have shown a warning since.
  change({ ...readStored(), [warning]: state });
}

export function showWarning(warning: string): void {
  const { [warning]: _gone, ...rest } = readStored();
  change(rest);
}

// Another tab hid or showed a warning: this one shows the same.
function onStorage(event: StorageEvent): void {
  const isOurs = event.key === STORAGE_KEY || event.key === null;
  if (!isOurs) return;
  hidden = readStored();
  for (const listener of listeners) listener();
}

function subscribeToHidden(listener: () => void): () => void {
  if (listeners.size === 0) globalThis.addEventListener?.("storage", onStorage as EventListener);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) globalThis.removeEventListener?.("storage", onStorage as EventListener);
  };
}

// The marks of the banners hidden right now. Each hidden banner adds one while
// it is mounted, so a warning that ends, or a chat that closes, takes its mark away.
type Mark = { token: object; warning: string; label: string; danger: boolean };
let marks: Mark[] = [];
const markListeners = new Set<() => void>();

function changeMarks(next: Mark[]): void {
  marks = next;
  for (const listener of markListeners) listener();
}

function subscribeToMarks(listener: () => void): () => void {
  markListeners.add(listener);
  return () => markListeners.delete(listener);
}

type HideableBannerProps = {
  warning: string; // what it warns about: "guard-rails", "network:<thread>"
  state: string; // how it stands now; the hide holds only while this stays the same
  mark: string; // the words on its mark in the status bar
  className?: string;
  title?: string;
  children: ReactNode;
};

export function HideableBanner({ warning, state, mark, className = "banner", title, children }: HideableBannerProps) {
  const isHiddenNow = useSyncExternalStore(subscribeToHidden, () => isHidden(warning, state), () => isHidden(warning, state));
  const isDanger = className.split(" ").includes("danger");
  useEffect(() => {
    if (!isHiddenNow) return;
    const token = {};
    changeMarks([...marks, { token, warning, label: mark, danger: isDanger }]);
    return () => changeMarks(marks.filter((each) => each.token !== token));
  }, [isHiddenNow, warning, mark, isDanger]);

  if (isHiddenNow) return null;
  return (
    <div className={className} title={title}>
      <button className="banner-hide" aria-label="Hide this warning" onClick={() => hideWarning(warning, state)} />
      {children}
    </div>
  );
}

// The status bar's row of hidden warnings; nothing while none is hidden.
export function WarningMarks() {
  const shown = useSyncExternalStore(subscribeToMarks, () => marks, () => marks);
  if (shown.length === 0) return null;
  // The same chat in two panes hides one warning, so it gets one mark.
  const once = shown.filter((each, i) => shown.findIndex((other) => other.warning === each.warning) === i);
  return (
    <div className="warning-marks" role="group" aria-label="Hidden warnings">
      {once.map((each) => (
        <button
          key={each.warning}
          className={each.danger ? "warning-mark danger" : "warning-mark"}
          title="Show this warning again"
          aria-label={`Show warning: ${each.label}`}
          onClick={() => showWarning(each.warning)}
        >
          {each.label}
        </button>
      ))}
    </div>
  );
}

// When this desk started, from the guard rails' answer: the one thing that
// differs between two runs of the same version. null until it arrives. The
// last answer is kept, so a banner that remounts (a page opens or closes)
// doesn't flash while it asks again. It asks again each time the live socket
// comes back, because a restart with the tab open never remounts the banner.
let lastRun: string | null = null;

async function askRun(): Promise<string | null> {
  const res = await deskFetch("/api/guard-rails").catch(() => null);
  const answer = res?.ok ? await res.json().catch(() => null) : null;
  return typeof answer?.startedAt === "number" ? String(answer.startedAt) : null;
}

export function useRun(): string | null {
  const [run, setRun] = useState(lastRun);
  const lostAt = useLostAt(useStore());
  useEffect(() => {
    if (lostAt !== null) return;
    let isCurrent = true;
    void askRun().then((answer) => {
      if (!isCurrent || answer === null) return;
      lastRun = answer;
      setRun(answer);
    });
    return () => {
      isCurrent = false;
    };
  }, [lostAt]);
  return run;
}

// What turned the sandbox off, from /api/status; undefined is the shell's DESK_UNSANDBOXED=1.
type UnsandboxedBy = "shell" | "settings" | "still-running" | undefined;

export function UnsandboxedBanner({ by }: { by?: UnsandboxedBy }) {
  const run = useRun();
  // The cause is part of the state, so a hidden banner shows again when the cause changes.
  return (
    <HideableBanner warning="unsandboxed" state={`${by ?? "shell"} run ${run}`} mark="Unsandboxed" className="banner danger">
      {by === "settings" && (
        <>
          Unsandboxed: you turned the sandbox off in <a href="#settings/guard-rails">Settings → Guard rails</a>, so commands run with your whole account, your files and the network.
        </>
      )}
      {by === "still-running" &&
        "Unsandboxed: the sandbox is back on, but programs started while it was off still run with your whole account, your files and the network. Each restarts in the sandbox on its next use; restart desk to end them all now."}
      {(by === "shell" || by === undefined) && "Unsandboxed: desk was started with DESK_UNSANDBOXED=1, so commands run with your whole account, your files and the network."}
    </HideableBanner>
  );
}
