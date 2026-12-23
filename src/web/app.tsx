// The frame of the UI: the status check, the core's banners, and either a page
// or whichever package fills the shell slot. The thread list and each chat are
// panels that packages fill; what they show comes from the store, which the
// live socket fills. This file exports only components (and types), so in dev
// mode an edit hot-swaps in place and keeps drafts.
import { useEffect, useRef, useState, type ReactNode } from "react";
import "./packages/index.ts";
import { deskFetch, GUARD_RAILS_CHANGED } from "./api.ts";
import { useKeys } from "./keys.ts";
import { AtLocalhost, SignedOut } from "./signed-out.tsx";
import { Slot } from "./slots.tsx";
import { showingChats, useSignedOut } from "./socket.ts";
import { StoreContext, useRestart, type Store } from "./store.ts";
import { useThemeApplier } from "./theme.ts";

export type Status =
  | { llm: "anthropic" | "fake"; version: string; defaultWorkspace: string; sandbox?: { kind: string | null } | { unsandboxed: true; by?: "shell" | "settings" | "still-running" } }
  | "signed-out"
  | null;

export function App({ store }: { store: Store }) {
  useThemeApplier();
  // desk refuses every request made at localhost, so there is nothing to load.
  if (location.hostname === "localhost") return <AtLocalhost />;
  return (
    <StoreContext.Provider value={store}>
      <Desk store={store} />
    </StoreContext.Provider>
  );
}

function Desk({ store }: { store: Store }) {
  const page = pageFromHash(useHash());
  const { status, expired } = useStatus();
  const restart = useRestart(store);
  const lostSession = useSignedOut(store);
  useKeys(store);
  // A browser that was never signed in has its socket refused too, which
  // reads as "revoked"; only a page seen signed in before that lost its
  // session. Remembered, because a later status check hears 401 or, once a
  // link signs this browser in elsewhere, 200.
  const sawSignedIn = useRef(false);
  const isSignedInNow = typeof status === "object" && status !== null;
  if (isSignedInNow && !lostSession) sawSignedIn.current = true;
  if (lostSession && sawSignedIn.current) return <SignedOut reason={lostSession} />;
  if (status === "signed-out") return <SignedOut reason={expired ? "expired" : null} />;
  const sandbox = status?.sandbox;
  const isUnsandboxed = sandbox !== undefined && "unsandboxed" in sandbox;
  const offBy = isUnsandboxed ? sandbox.by : undefined;
  const banner = (
    <>
      {isUnsandboxed && (
        <div className="banner danger">
          {offBy === "settings" && (
            <>
              Unsandboxed: you turned the sandbox off in <a href="#settings/guard-rails">Settings → Guard rails</a>, so commands run with your whole account, your files and the network.
            </>
          )}
          {offBy === "still-running" &&
            "Unsandboxed: the sandbox is back on, but programs started while it was off still run with your whole account, your files and the network. Each restarts in the sandbox on its next use; restart desk to end them all now."}
          {(offBy === "shell" || offBy === undefined) &&
            "Unsandboxed: desk was started with DESK_UNSANDBOXED=1, so commands run with your whole account, your files and the network."}
        </div>
      )}
      {restart === "restarting" && <div className="banner">desk is restarting after a code change</div>}
      {restart === "failed" && <div className="banner">desk failed to start after a code change; fix it and save</div>}
      <Slot name="status" props={{ store, status, page }} />
    </>
  );
  const shellProps: ShellProps = { store, status, banner };
  // A page, such as the connect screen, takes the main area whichever shell is in use.
  if (page) return <PageView {...shellProps} page={page} />;
  // The layout is a package in the shell slot; with none, one chat at a time.
  return <Slot name="shell" props={shellProps} fallback={SingleChat} />;
}

// What a shell draws with. The thread list and each chat are panels, of kinds
// "threads" and "chat", that packages fill.
export type ShellProps = { store: Store; status: Exclude<Status, "signed-out">; banner: ReactNode };

function PageView({ store, status, banner, page }: ShellProps & { page: string }) {
  return (
    <div className="app">
      <Slot name="panel" keyedBy="threads" props={{ store, active: null, defaultWorkspace: status?.defaultWorkspace ?? "", version: status?.version ?? "" }} />
      <main className="chat">
        {banner}
        <Slot name="page" keyedBy={page} props={{ params: {} }} />
      </main>
    </div>
  );
}

function SingleChat({ store, status, banner }: ShellProps) {
  const thread = threadFromHash(useHash());
  // Desk ends YOLO in a chat no page shows, so the page says which one it does.
  useEffect(() => {
    showingChats(store, thread ? [thread] : []);
  }, [store, thread]);
  return (
    <div className="app">
      <Slot name="panel" keyedBy="threads" props={{ store, active: thread, defaultWorkspace: status?.defaultWorkspace ?? "", version: status?.version ?? "" }} />
      <main className="chat">
        {banner}
        {thread ? <Slot key={thread} name="panel" keyedBy="chat" props={{ store, thread }} /> : <p className="empty">Pick a thread or start a new one.</p>}
      </main>
    </div>
  );
}

// Read again on a change of page or chat (leaving a page may have connected a
// model), when Settings announces a guard rail's switch changed, and on coming
// back to the tab, so the sandbox turned off in another tab or by hand in
// permissions.json shows its banner too.
function useStatus(): { status: Status; expired: boolean } {
  const [status, setStatus] = useState<Status>(null);
  const [expired, setExpired] = useState(false);
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    const reread = () => setChanges((n) => n + 1);
    const events = [GUARD_RAILS_CHANGED, "hashchange", "focus"];
    for (const name of events) window.addEventListener(name, reread);
    return () => {
      for (const name of events) window.removeEventListener(name, reread);
    };
  }, []);
  useEffect(() => {
    void deskFetch("/api/status").then(async (res) => {
      if (res.ok) return setStatus(await res.json());
      if (res.status !== 401) return;
      setExpired((await res.text()) === "Session expired");
      setStatus("signed-out");
    });
  }, [changes]);
  return { status, expired };
}

function threadFromHash(hash: string): string | null {
  const match = hash.match(/^#t-(.+)$/);
  return match ? match[1]! : null;
}

// Any other "#<path>" names a page a package contributes. "#<path>/<part>"
// is the same page, which reads the part itself, such as #settings/connectors.
function pageFromHash(hash: string): string | null {
  if (threadFromHash(hash)) return null;
  const match = hash.match(/^#([a-z][a-z0-9-]*)(\/[a-z0-9-]+)?$/);
  return match ? match[1]! : null;
}

function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const onChange = () => setHash(location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash;
}
