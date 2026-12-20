// What the page knows about terminals: whether the owner's switch is on, and
// which are running. The status item `>_ 2` shows them while any run
// (docs/spec/terminal.md, decision 11); the palette, the key and Settings read
// the same answer, so each says the same thing.
import { useEffect, useState, useSyncExternalStore } from "react";
import { deskFetch, GUARD_RAILS_CHANGED } from "../../api.ts";
import { showTerminal } from "../panes/keys.ts";
import { terminalName } from "../panes/layout.ts";
import { cleanTitle } from "./osc.ts";
import { tabOf } from "./socket.ts";
import "./opening.css";

type Listed = { id: string; folder: string; title: string; state: "running" | "exited" };
// unknown: not asked yet. off: desk refused, which is how it says the switch is
// off; why is desk's own reason, which can be another one (dev mode, an unreadable file).
type Shown = { switch: "unknown" | "off" | "on"; listed: Listed[]; why?: string };

let switchWasOn = false;
let shown: Shown = { switch: "unknown", listed: [] };
const listeners = new Set<() => void>();

function show(next: Shown): void {
  shown = next;
  for (const listener of listeners) listener();
}

// A 401 or a desk that can't be reached says nothing about the switch, so the last answer stays.
async function read(): Promise<void> {
  const res = await deskFetch("/api/terminals").catch(() => null);
  if (res === null || res.status === 401) return;
  if (res.status === 403) return show({ switch: "off", listed: [], why: await res.text().catch(() => "") });
  if (!res.ok) return;
  const listed = await res.json().catch(() => null);
  if (Array.isArray(listed)) show({ switch: "on", listed });
}

// Parts of the page that ask at the same moment share one request.
let reading: Promise<void> | null = null;

export function refreshTerminals(): Promise<void> {
  reading ??= read().finally(() => {
    reading = null;
  });
  return reading;
}

export function terminalIsOn(): boolean {
  return shown.switch === "on";
}

// desk's reason for refusing, or null when it gave none or isn't refusing.
export function terminalOffWhy(): string | null {
  return shown.switch === "off" && shown.why ? shown.why : null;
}

// Shows a terminal in the panes. A page (Settings) hides the panes, so the
// page is left first, and the panes show the terminal once they are back.
export function showInPanes(id: string, folder: string): void {
  const isOnAPage = location.hash !== "" && !location.hash.startsWith("#t-");
  if (isOnAPage) location.hash = "";
  showTerminal(tabOf(id), folder);
}

export function runningTerminals(): Listed[] {
  return shown.listed.filter((each) => each.state === "running");
}

export function exitedTerminals(): Listed[] {
  return shown.listed.filter((each) => each.state === "exited");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTerminals(): Shown {
  return useSyncExternalStore(subscribe, () => shown, () => shown);
}

const POLL_MS = 5000;

// Reads the terminals when the switch turned on since the last look, so a
// switch that stays on while dev mode refuses doesn't make a request a tick.
async function readSwitch(): Promise<void> {
  const res = await deskFetch("/api/guard-rails").catch(() => null);
  if (!res?.ok) return;
  const answer = await res.json().catch(() => null);
  const isOn = answer?.terminal?.on === true;
  const turnedOn = isOn && !switchWasOn;
  switchWasOn = isOn;
  if (turnedOn) await refreshTerminals();
}

// Reads on load, when the owner comes back to the tab (a hand edit of
// permissions.json) and when Settings says a switch changed. Every few seconds
// it asks again, to see a program exit or a terminal another browser opened.
// While the switch is off it asks the guard rails instead, which never refuse,
// and reads the terminals once they say it turned on.
function useKeepRead(isOn: boolean, page: string | null): void {
  useEffect(() => {
    void refreshTerminals();
  }, [page]);
  useEffect(() => {
    const reread = () => void refreshTerminals();
    window.addEventListener("focus", reread);
    window.addEventListener(GUARD_RAILS_CHANGED, reread);
    return () => {
      window.removeEventListener("focus", reread);
      window.removeEventListener(GUARD_RAILS_CHANGED, reread);
    };
  }, []);
  useEffect(() => {
    const timer = setInterval(() => void (isOn ? refreshTerminals() : readSwitch()), POLL_MS);
    return () => clearInterval(timer);
  }, [isOn]);
}

export function TerminalsStatus({ page }: { page: string | null }) {
  const { switch: state } = useTerminals();
  useKeepRead(state === "on", page);
  const [isOpen, setOpen] = useState(false);
  const running = runningTerminals();
  if (running.length === 0) return null;

  function open(each: Listed): void {
    showInPanes(each.id, each.folder);
    setOpen(false);
  }
  return (
    <div className="terminal-status">
      <button className="terminal-status-count" aria-expanded={isOpen} aria-label={`${running.length} ${running.length === 1 ? "terminal" : "terminals"} running`} onClick={() => setOpen(!isOpen)}>
        {`>_ ${running.length}`}
      </button>
      {isOpen && (
        <ul className="terminal-status-list">
          {running.map((each) => (
            <li key={each.id}>
              <button className="terminal-action" title={each.folder} onClick={() => open(each)}>
                {each.title ? cleanTitle(each.title) : terminalName(each.folder)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
