// The whole UI: thread list on the left, the selected thread on the right.
// Everything shown comes from the store, which the live socket fills; the
// only requests made here are the two POSTs and a status check.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type UIEvent } from "react";
import { conversationOrder } from "../loop/request.ts";
import type { EventData, StoredEvent, ThreadSummary } from "../types.ts";
import { Markdown } from "./markdown.tsx";
import { useLive, useThread, useThreads, type Store } from "./store.ts";

type Status = { llm: "anthropic" | "fake" } | "signed-out" | null;

export function App({ store }: { store: Store }) {
  const status = useStatus();
  const thread = useHashThread();
  if (status === "signed-out") return <SignedOut />;
  return (
    <div className="app">
      <Sidebar store={store} active={thread} />
      <main className="chat">
        {status?.llm === "fake" && (
          <div className="banner">Fake model: replies are canned. Set up Anthropic credentials and restart desk to talk to Claude.</div>
        )}
        {thread ? <Chat key={thread} store={store} thread={thread} /> : <p className="empty">Pick a thread or start a new one.</p>}
      </main>
    </div>
  );
}

function useStatus(): Status {
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    void fetch("/api/status").then(async (res) => {
      if (res.status === 401) return setStatus("signed-out");
      if (res.ok) setStatus(await res.json());
    });
  }, []);
  return status;
}

function threadFromHash(): string | null {
  const match = location.hash.match(/^#t-(.+)$/);
  return match ? match[1]! : null;
}

function useHashThread(): string | null {
  const [thread, setThread] = useState(threadFromHash);
  useEffect(() => {
    const onChange = () => setThread(threadFromHash());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return thread;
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
      <p>This browser is not signed in. Open the setup link desk printed when it started.</p>
      <p>Each link works once; restart desk to get a new one.</p>
    </div>
  );
}

function Sidebar({ store, active }: { store: Store; active: string | null }) {
  const threads = useThreads(store);
  const [error, setError] = useState<string | null>(null);

  async function newThread() {
    try {
      const { id } = await postJson("/api/threads", {});
      setError(null);
      location.hash = `#t-${id}`;
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <nav className="sidebar">
      <button onClick={newThread}>New thread</button>
      {error && <p className="error">{error}</p>}
      <ul>
        {threads.map((thread) => (
          <li key={thread.id} className={thread.id === active ? "active" : undefined}>
            <a href={`#t-${thread.id}`}>{threadLabel(store, thread)}</a>
            {thread.running && <span className="running" title="Replying" />}
          </li>
        ))}
      </ul>
    </nav>
  );
}

// Threads can't be renamed yet, so an untouched title falls back to the first
// message. The sidebar re-renders on every event (each one bumps updatedAt),
// so reading events here stays current.
function threadLabel(store: Store, thread: ThreadSummary): string {
  const firstMessage = store.get().events.get(thread.id)?.find((event) => event.type === "msg.user");
  if (thread.title !== "New thread" || !firstMessage) return thread.title;
  return (firstMessage.data as EventData["msg.user"]).text.slice(0, 80);
}

function Chat({ store, thread }: { store: Store; thread: string }) {
  const events = useThread(store, thread);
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
      <div className="messages" onScroll={onScroll}>
        {shown.map((event) => (
          <EventView key={event.id} event={event} />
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
      <Composer thread={thread} />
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

function EventView({ event }: { event: StoredEvent }) {
  if (event.type === "msg.user") {
    return <div className="msg user">{(event.data as EventData["msg.user"]).text}</div>;
  }
  if (event.type === "msg.assistant") {
    const data = event.data as EventData["msg.assistant"];
    // Thinking blocks are kept in the log for the API but never shown.
    const textBlocks = data.content.filter((block) => block.type === "text");
    const text = textBlocks.map((block) => block.text).join("\n\n");
    return (
      <div className="msg">
        {text && <Markdown text={text} />}
        {data.stopReason === "refusal" && <div className="notice">The model declined to answer this.</div>}
      </div>
    );
  }
  if (event.type === "execution.ended") {
    const data = event.data as EventData["execution.ended"];
    if (data.outcome !== "failed") return null;
    return <div className="msg notice error">The reply failed: {data.error ?? "unknown error"}</div>;
  }
  return null;
}

function Composer({ thread }: { thread: string }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function send() {
    const message = text.trim();
    if (!message) return;
    setText("");
    try {
      await postJson(`/api/threads/${thread}/messages`, { text: message, clientId: crypto.randomUUID() });
      setError(null);
    } catch (err) {
      setText(message);
      setError(String(err));
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // isComposing: Enter that confirms an IME candidate must not send.
    const isSend = e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
    if (!isSend) return;
    e.preventDefault();
    void send();
  }

  return (
    <div className="composer">
      {error && <p className="error">{error}</p>}
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Message desk (Enter sends, Shift+Enter for a new line)"
        autoFocus
      />
    </div>
  );
}
