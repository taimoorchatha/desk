// The whole UI: thread list on the left, the selected thread on the right,
// laid out by whichever package fills the shell slot. Everything shown comes
// from the store, which the live socket fills; the only requests made here are
// the POSTs and a status check. This file exports only components (and types),
// so in dev mode an edit hot-swaps in place and keeps drafts.
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type UIEvent } from "react";
import { conversationOrder } from "../loop/request.ts";
import type { Delivery, EventData, StoredEvent, ThreadSummary } from "../types.ts";
import { deliveryForKey } from "./delivery.ts";
import { Logo } from "./logo.tsx";
import { Markdown } from "./markdown.tsx";
import { lastChoice, useModels } from "./models.ts";
import "./packages/index.ts";
import { Slot } from "./slots.tsx";
import { StoreContext, useHeld, useLive, useRestart, useThread, useThreads, type Store } from "./store.ts";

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
  useConnectOnStart(status);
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
      {status?.llm === "fake" && !page && (
        <div className="banner">
          Fake model: replies are canned. <a href="#connect">Connect a model</a> to talk to Claude.
        </div>
      )}
    </>
  );
  const shellProps: ShellProps = { store, status, banner, Sidebar, Chat };
  // A page, such as the connect screen, takes the main area whichever shell is in use.
  if (page) return <PageView {...shellProps} page={page} />;
  // The layout is a package in the shell slot; with none, one chat at a time.
  return <Slot name="shell" props={shellProps} fallback={SingleChat} />;
}

// What a shell draws with. The thread list and the chat view are handed in,
// not imported, until they become packages of their own.
export type ShellProps = { store: Store; status: Exclude<Status, "signed-out">; banner: ReactNode; Sidebar: typeof Sidebar; Chat: typeof Chat };

function PageView({ store, status, banner, page }: ShellProps & { page: string }) {
  return (
    <div className="app">
      <Sidebar store={store} active={null} defaultWorkspace={status?.defaultWorkspace ?? ""} version={status?.version ?? ""} />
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
      <Sidebar store={store} active={thread} defaultWorkspace={status?.defaultWorkspace ?? ""} version={status?.version ?? ""} />
      <main className="chat">
        {banner}
        {thread ? <Chat key={thread} store={store} thread={thread} /> : <p className="empty">Pick a thread or start a new one.</p>}
      </main>
    </div>
  );
}

function useStatus(page: string | null): Status {
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    void fetch("/api/status").then(async (res) => {
      if (res.status === 401) return setStatus("signed-out");
      if (res.ok) setStatus(await res.json());
    });
  }, [page]);
  return status;
}

// Opening desk with no working model shows the connect page first; a link
// straight to a thread or page goes there instead. The URL is read at the
// first render, because a shell may put a saved chat in it before the status
// arrives.
function useConnectOnStart(status: Status) {
  const asked = useRef(false);
  const openedPlain = useRef(location.hash === "");
  useEffect(() => {
    const answered = status !== null && status !== "signed-out";
    if (asked.current || !answered) return;
    asked.current = true;
    if (status.llm === "fake" && openedPlain.current) location.hash = "#connect";
  }, [status]);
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

async function postJson(path: string, body: unknown): Promise<any> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res.json();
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

type SidebarProps = {
  store: Store;
  active: string | null;
  defaultWorkspace: string;
  version: string;
  onThreadClick?: (thread: string, e: MouseEvent) => void; // lets a shell open a thread its own way
};

function Sidebar({ store, active, defaultWorkspace, version, onThreadClick }: SidebarProps) {
  const threads = useThreads(store);
  const models = useModels();
  const [error, setError] = useState<string | null>(null);
  // The folder the new thread will work in; null while the form is closed.
  const [workspace, setWorkspace] = useState<string | null>(null);

  async function newThread(e: FormEvent) {
    e.preventDefault();
    // The last model is sent only while the model list holds it, and its effort
    // only if that model takes it; anything else, including an empty field or
    // a list not loaded yet, is left to the server's default.
    const { model, effort } = lastChoice();
    const listed = models.find((each) => each.id === model);
    const takesEffort = effort !== undefined && listed?.efforts.includes(effort);
    const body = {
      workspace: workspace?.trim() || undefined,
      model: listed ? model : undefined,
      effort: takesEffort ? effort : undefined,
    };
    try {
      const { id } = await postJson("/api/threads", body);
      setError(null);
      setWorkspace(null);
      location.hash = `#t-${id}`;
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <nav className="sidebar">
      <div className="brand">
        <Logo />
        <span>desk</span>
      </div>
      {workspace === null ? (
        <button onClick={() => setWorkspace(defaultWorkspace)}>New thread</button>
      ) : (
        <form className="new-thread" onSubmit={newThread}>
          <label>
            Workspace folder
            <input value={workspace} onChange={(e) => setWorkspace(e.target.value)} autoFocus />
          </label>
          <button type="submit">Start</button>
          <button type="button" onClick={() => setWorkspace(null)}>Cancel</button>
        </form>
      )}
      {error && <p className="error">{error}</p>}
      <ul>
        {threads.map((thread) => (
          <li key={thread.id} className={thread.id === active ? "active" : undefined}>
            <a href={`#t-${thread.id}`} onClick={(e) => onThreadClick?.(thread.id, e)}>{threadLabel(store, thread)}</a>
            {thread.running && <span className="running" title="Replying" />}
            <Slot name="thread.mark" props={{ thread: thread.id }} />
          </li>
        ))}
      </ul>
      <a className="settings-link" href="#settings">Settings</a>
      {version && <footer className="version">desk {version}</footer>}
    </nav>
  );
}

// Threads can't be renamed yet, so an untouched title falls back to the
// owner's first message. The sidebar re-renders on every event (each one bumps updatedAt),
// so reading events here stays current.
function threadLabel(store: Store, thread: ThreadSummary): string {
  const isOwners = (event: StoredEvent) => event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;
  const firstMessage = store.get().events.get(thread.id)?.find(isOwners);
  if (thread.title !== "New thread" || !firstMessage) return thread.title;
  return (firstMessage.data as EventData["msg.user"]).text.slice(0, 80);
}

// A shell with several chats on screen says which one takes the caret when it appears.
function Chat({ store, thread, autoFocus = true }: { store: Store; thread: string; autoFocus?: boolean }) {
  const events = useThread(store, thread);
  const running = useThreads(store).some((summary) => summary.id === thread && summary.running);
  const live = useLive(store, thread);
  const shown = useMemo(() => displayOrder(events), [events]);
  const bottom = useRef<HTMLDivElement>(null);
  // Measured on scroll, before new content arrives, so reading it after a render
  // tells whether the reader was at the bottom rather than whether they still are.
  const atBottom = useRef(true);
  function onScroll(e: UIEvent<HTMLDivElement>) {
    const view = e.currentTarget;
    atBottom.current = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
  }
  // Braces matter: newer browsers return a Promise from scrollIntoView, and an
  // effect that returns anything but a function crashes React on cleanup.
  useEffect(() => {
    if (!atBottom.current) return;
    bottom.current?.scrollIntoView({ block: "end" });
  }, [events.length, live?.text]);

  return (
    <>
      <Slot name="chat.header" props={{ thread }} />
      <div className="messages" onScroll={onScroll}>
        {shown.map((event) => (
          <Slot key={event.id} name="message.renderer" keyedBy={event.type} props={{ event, events: shown, store }} />
        ))}
        {live && (
          <div className="msg">
            <Markdown text={live.text} />
            <span className="caret" />
            {live.status && <div className="status">{live.status}</div>}
          </div>
        )}
        <div ref={bottom} />
      </div>
      <Composer store={store} thread={thread} running={running} events={events} autoFocus={autoFocus} />
    </>
  );
}

// Messages appear in the order the model saw them. Any other event follows the
// newest reply of its execution logged before it, so a notice stays with its
// reply; without one it follows everything logged before it. That is the
// earlier-logged event shown last, not the one logged last, because a reply can
// be shown above a message logged before it. Events that conversationOrder
// leaves out (such as a queued message) also land by log position.
function displayOrder(events: StoredEvent[]): StoredEvent[] {
  const ordered = conversationOrder(events);
  const shownAt = new Map(ordered.map((event, index) => [event.id, index]));
  const leading: StoredEvent[] = [];
  const following = new Map<string, StoredEvent[]>();
  const newestReplyByExecution = new Map<string, string>();
  let lastShownIndex = -1;

  for (const event of events) {
    const executionId = (event.data as { executionId?: string } | null)?.executionId;
    const index = shownAt.get(event.id);
    if (index !== undefined) {
      lastShownIndex = Math.max(lastShownIndex, index);
      if (event.type === "msg.assistant" && executionId) newestReplyByExecution.set(executionId, event.id);
      continue;
    }
    const reply = executionId ? newestReplyByExecution.get(executionId) : undefined;
    const anchor = reply ?? ordered[lastShownIndex]?.id;
    if (!anchor) {
      leading.push(event);
      continue;
    }
    const after = following.get(anchor) ?? [];
    after.push(event);
    following.set(anchor, after);
  }
  return [...leading, ...ordered.flatMap((event) => [event, ...(following.get(event.id) ?? [])])];
}

type ComposerProps = { store: Store; thread: string; running: boolean; events: StoredEvent[]; autoFocus: boolean };

function Composer({ store, thread, running, events, autoFocus }: ComposerProps) {
  const held = useHeld(store, thread);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function post(path: string, body: unknown): Promise<boolean> {
    try {
      await postJson(path, body);
      setError(null);
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    }
  }

  async function send(delivery: Delivery) {
    const message = text.trim();
    if (!message) return;
    setText("");
    const sent = await post(`/api/threads/${thread}/messages`, { text: message, clientId: crypto.randomUUID(), delivery });
    if (!sent) setText(message);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const delivery = deliveryForKey({ key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, isComposing: e.nativeEvent.isComposing });
    if (!delivery) return;
    e.preventDefault();
    void send(delivery);
  }

  function onChange(value: string) {
    setText(value);
    if (value !== "") store.typed(thread);
  }

  let hint = running
    ? "Enter steers this reply · Alt+Enter queues for after it · Shift+Enter for a new line"
    : "Enter sends · Shift+Enter for a new line";
  if (held) hint = held;
  return (
    <div className="composer">
      {error && <p className="error">{error}</p>}
      <textarea value={text} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} placeholder="Message desk" autoFocus={autoFocus} disabled={held !== undefined} />
      <div className="composer-bar">
        <span className="hint">{hint}</span>
        <Slot name="composer.action" props={{ thread, running, events }} />
        {running && <button onClick={() => void post(`/api/threads/${thread}/stop`, {})}>Stop</button>}
      </div>
    </div>
  );
}
