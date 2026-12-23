// The Browser panel (docs/spec/browser.md, "Watching the agent's browser"): in
// a chat that has used the browser, "Browser" opens a live view of it. The page
// is a JPEG frame; its tabs and URL are plain text, never links, since a click
// would open the owner's own browser on a page nobody checked. Take over gives
// the owner the browser (control.tsx) until they hand it back.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BrowserView, EventData, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { CopyButton } from "../../markdown.tsx";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useBrowserView, useStore, type Store } from "../../store.ts";
import { OwnerControls } from "./control.tsx";
import { Jpeg } from "./screenshot.tsx";

// desk stops a watch 30 s after its last renewal, so a closed tab stops the frames.
const RENEW_MS = 20_000;

type Watch = { open: boolean; network: boolean; stale?: BrowserView | null };

function isBrowserCall(event: StoredEvent): boolean {
  return event.type === "tool.started" && (event.data as EventData["tool.started"]).name.startsWith("browser_");
}

// A chat's events only grow, and a chat that once used the browser always has,
// so each check reads only the events that came since the last.
type Scanned = { thread: string; length: number; used: boolean };
function usedBrowser(events: StoredEvent[], scanned: Scanned): boolean {
  if (!scanned.used) scanned.used = events.slice(scanned.length).some(isBrowserCall);
  scanned.length = events.length;
  return scanned.used;
}

export function BrowserPanel({ thread }: ChatHeaderProps) {
  const store = useStore();
  const scanned = useRef<Scanned>({ thread, length: 0, used: false });
  if (scanned.current.thread !== thread) scanned.current = { thread, length: 0, used: false };
  const snapshot = () => usedBrowser(store.get().events.get(thread) ?? [], scanned.current);
  const used = useSyncExternalStore((fn) => store.subscribe(`thread:${thread}`, fn), snapshot, snapshot);
  const [isOpen, setOpen] = useState(false);
  // Taking over from an ask card opens the panel, in every tab showing the chat.
  const isOwners = useBrowserView(store, thread)?.owner === true;
  if (!used) return null;
  const isShown = isOpen || isOwners;
  return (
    <div className="browser-panel">
      <button className="link" aria-expanded={isShown} onClick={() => setOpen(!isShown)}>
        {isShown ? "▾" : "▸"} Browser
      </button>
      {isShown && <LiveView thread={thread} store={store} />}
    </div>
  );
}

function LiveView({ thread, store }: { thread: string; store: Store }) {
  const view = useBrowserView(store, thread);
  const [watch, setWatch] = useState<Watch | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The frame showing when the owner handed back, so the controls go at once
  // rather than at the next frame.
  const [handedBack, setHandedBack] = useState<BrowserView | null>(null);

  // A frame held from before a browser that has since closed unwatched is
  // stale: it shows only once a newer frame replaces it.
  useEffect(() => {
    async function renew() {
      try {
        const answer: Watch = await postJson(`/api/threads/${thread}/browser/watch`, {});
        setWatch({ ...answer, stale: answer.open ? undefined : store.get().browsers.get(thread) });
        setError(null);
      } catch (err) {
        setError(String(err));
      }
    }
    void renew();
    const timer = setInterval(() => void renew(), RENEW_MS);
    return () => clearInterval(timer);
  }, [thread, store]);

  async function takeOver() {
    try {
      await postJson(`/api/threads/${thread}/browser/take`, {});
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }

  async function close() {
    try {
      await postJson(`/api/threads/${thread}/browser/close`, {});
      setWatch({ open: false, network: false, stale: store.get().browsers.get(thread) });
    } catch (err) {
      setError(String(err));
    }
  }

  const shown = view && view !== watch?.stale ? view : null;
  const isOwners = shown?.owner === true && shown !== handedBack;
  if (isOwners) return <OwnerControls thread={thread} view={shown} onHandBack={() => setHandedBack(shown)} />;
  let state = "";
  if (!shown && view === null) state = "The browser closed.";
  else if (!shown && watch?.open) state = "Waiting for the page…";
  else if (!shown && watch) state = "No browser is open in this chat. The chat's next browser call opens one.";
  const canClose = view !== null && (shown !== null || watch?.open === true);
  const network = shown ? shown.network : watch?.network;
  return (
    <div className="browser-live">
      {shown && <Page view={shown} />}
      {state && <p className="notice">{state}</p>}
      {canClose && (
        <div className="browser-bar">
          <span>network {network ? "on" : "off"}</span>
          <button onClick={() => void takeOver()}>Take over</button>
          <button onClick={() => void close()}>Close</button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function Page({ view }: { view: BrowserView }) {
  const current = view.tabs.find((tab) => tab.id === view.current);
  return (
    <>
      <Jpeg data={view.jpeg} label="The chat's browser, as it is now" />
      {current && (
        <div className="browser-url">
          <code>{current.url}</code>
          <CopyButton text={current.url} />
        </div>
      )}
      {view.tabs.length > 1 && (
        <ul className="browser-tabs">
          {view.tabs.map((tab) => (
            <li key={tab.id} aria-current={tab.id === view.current}>
              {tab.title || "(no title)"} <span className="notice">{tab.url}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
