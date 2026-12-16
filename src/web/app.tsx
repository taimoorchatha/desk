// The frame of the UI: the status check, the core's banners, and either a page
// or whichever package fills the shell slot. The thread list and each chat are
// panels that packages fill; what they show comes from the store, which the
// live socket fills. This file exports only components (and types), so in dev
// mode an edit hot-swaps in place and keeps drafts.
import { useEffect, useState, type ReactNode } from "react";
import "./packages/index.ts";
import { deskFetch } from "./api.ts";
import { Slot } from "./slots.tsx";
import { StoreContext, useRestart, type Store } from "./store.ts";

export type Status =
  | { llm: "anthropic" | "fake"; version: string; defaultWorkspace: string; sandbox?: { kind: string | null } | { unsandboxed: true } }
  | "signed-out"
  | null;

export function App({ store }: { store: Store }) {
  return (
    <StoreContext.Provider value={store}>
      <Desk store={store} />
    </StoreContext.Provider>
  );
}

function Desk({ store }: { store: Store }) {
  const page = pageFromHash(useHash());
  // Read again on leaving a page, which may have connected a model.
  const status = useStatus(page);
  const restart = useRestart(store);
  if (status === "signed-out") return <SignedOut />;
  const sandbox = status?.sandbox;
  const isUnsandboxed = sandbox !== undefined && "unsandboxed" in sandbox;
  const banner = (
    <>
      {isUnsandboxed && (
        <div className="banner danger">
          Unsandboxed: desk was started with DESK_UNSANDBOXED=1, so commands run with your whole account, your files and the network.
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

function useStatus(page: string | null): Status {
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    void deskFetch("/api/status").then(async (res) => {
      if (res.status === 401) return setStatus("signed-out");
      if (res.ok) setStatus(await res.json());
    });
  }, [page]);
  return status;
}

function threadFromHash(hash: string): string | null {
  const match = hash.match(/^#t-(.+)$/);
  return match ? match[1]! : null;
}

// Any other "#<path>" names a page a package contributes.
function pageFromHash(hash: string): string | null {
  if (threadFromHash(hash)) return null;
  const match = hash.match(/^#([a-z][a-z0-9-]*)$/);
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

function SignedOut() {
  return (
    <div className="signed-out">
      <h1>desk</h1>
      <p>This browser is not signed in. To sign it in, run this in a terminal and open the link it prints:</p>
      <pre>desk link</pre>
      <p>Each link works once, within 10 minutes. If you run desk from its source, run <code>bun run dev link</code> instead.</p>
    </div>
  );
}
