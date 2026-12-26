// The links between a record and the chats that continue it (docs/spec/
// import.md, decision 4): a continued chat's header says "Continues
// "<title>", imported from Codex", the record says "Continued in <chat>",
// and a summary chat, once its reply is done, offers "Continue from this
// summary". Titles are the records' and chats' own words: text only.
import { useMemo, useState } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useInPlaceChat, useRunning, useStore, useThread, useThreadLabel, useThreads, type Store } from "../../store.ts";
import { countText, dateText, recordFacts } from "./requests.ts";
import { sourceName } from "./settings.tsx";

type Continues = NonNullable<EventData["thread.created"]["continues"]>;

function createdOf(events: StoredEvent[]): EventData["thread.created"] | undefined {
  return events.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
}

function ChatLink({ store, thread }: { store: Store; thread: string }) {
  const label = useThreadLabel(store, thread);
  return <a href={`#t-${thread}`}>{label ?? "a chat"}</a>;
}

// The record's own line: every chat that continues it or summarizes it, oldest first.
export function ContinuedIn({ store, record }: { store: Store; record: string }) {
  const threads = useThreads(store);
  const chats = useMemo(() => {
    const continuing = threads.filter((thread) => createdOf(store.get().events.get(thread.id) ?? [])?.continues?.record === record);
    return continuing.reverse().map((thread) => thread.id);
  }, [threads, record]);
  if (chats.length === 0) return null;
  return (
    <p className="notice">
      Continued in{" "}
      {chats.map((chat, i) => (
        <span key={chat}>
          {i > 0 && ", "}
          <ChatLink store={store} thread={chat} />
        </span>
      ))}
    </p>
  );
}

// A continued chat's header line, and a summary chat's way on.
export function ContinuesHeader({ thread }: ChatHeaderProps) {
  const store = useStore();
  const continues = createdOf(useThread(store, thread))?.continues;
  if (!continues) return null;
  return <ContinuesLine store={store} thread={thread} continues={continues} />;
}

function ContinuesLine({ store, thread, continues }: { store: Store; thread: string; continues: Continues }) {
  const recordEvents = useThread(store, continues.record);
  const title = useThreadLabel(store, continues.record) ?? "an imported chat";
  const facts = recordFacts(recordEvents);
  const source = facts.imported ? sourceName(facts.imported.source) : "another tool";
  // In place, the record's messages are right above, so the line says where they came from.
  if (continues.inPlace) {
    const header = [`Imported from ${source}`, dateText(facts.imported?.createdAt ?? facts.imported?.updatedAt), facts.messages === undefined ? "" : countText(facts.messages, "message")];
    return (
      <div className="record-header">
        <p className="notice">{header.filter(Boolean).join(" · ")}, continued here{facts.isHidden && " · its import was undone"}</p>
      </div>
    );
  }
  const verb = continues.how === "summarize" ? "Summarizes" : "Continues";
  return (
    <div className="record-header">
      <p className="notice">
        {verb} "{title}", imported from {source} · <a href={`#t-${continues.record}`}>Open</a>
        {facts.isHidden && " · its import was undone"}
      </p>
      {continues.how === "summarize" && <FromSummary store={store} thread={thread} record={continues.record} />}
    </div>
  );
}

function isSummaryDone(events: StoredEvent[]): boolean {
  const ended = events.findLast((event) => event.type === "execution.ended")?.data as EventData["execution.ended"] | undefined;
  return ended?.outcome === "done";
}

// "Continue from here" on the owner's message, then Summarize: the words to
// rewrite wait in the summary chat's box, which opens with them.
const draftKey = (chat: string) => `desk.summary-draft.${chat}`;

export function leaveSummaryDraft(chat: string, text: string) {
  if (typeof sessionStorage === "undefined") return;
  sessionStorage.setItem(draftKey(chat), text);
}

function summaryDraft(chat: string): string {
  if (typeof sessionStorage === "undefined") return "";
  return sessionStorage.getItem(draftKey(chat)) ?? "";
}

// Continuing from a summary carries the summary and the newest messages, on
// the summary chat's own model.
function FromSummary({ store, thread, record }: { store: Store; thread: string; record: string }) {
  const events = useThread(store, thread);
  const running = useRunning(store, thread);
  const [text, setText] = useState(() => summaryDraft(thread));
  const [isOpen, setOpen] = useState(text !== "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One per draft, so a retried send finds the chat the first one made.
  const [clientId, setClientId] = useState(() => crypto.randomUUID());
  const inPlaceChat = useInPlaceChat(store, record);
  if (running || !isSummaryDone(events)) return null;
  // A summary of the whole record continues it in place, and a record has
  // one chat in place: once it has, that chat can't take a summary.
  const isOfWholeRecord = createdOf(events)?.continues?.at === undefined;
  if (isOfWholeRecord && inPlaceChat) {
    return (
      <p className="notice">
        This chat already goes on in place, so this summary can't be carried into it. <a href={`#t-${inPlaceChat}`}>Open it</a>
      </p>
    );
  }
  if (!isOpen) return <button type="button" className="link" onClick={() => setOpen(true)}>Continue from this summary</button>;

  async function send() {
    const message = text.trim();
    if (message === "") return;
    const created = createdOf(events);
    setBusy(true);
    setError(null);
    try {
      // A summary of a cut (Continue from here) makes a chat of its own; one of the whole record continues it in place.
      const inPlace = isOfWholeRecord ? true : undefined;
      const body = { how: "summary", summary: thread, text: message, clientId, model: created?.model, provider: created?.provider, inPlace };
      const { id, existing } = await postJson(`/api/imports/records/${encodeURIComponent(record)}/continue`, body);
      // Another tab continued the record in place first. Nothing was sent;
      // the draft stays until the list learns that chat and the line above says so.
      if (existing) {
        setBusy(false);
        return;
      }
      // The new chat opens in the main pane, so this view may stay on screen
      // in another: the next Continue is a new draft.
      setText("");
      if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(draftKey(thread));
      setClientId(crypto.randomUUID());
      setOpen(false);
      location.hash = `#t-${id}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }
  return (
    <div className="from-summary">
      {error && <p className="error">{error}</p>}
      <textarea aria-label="Continue from this summary" placeholder="Your first message in the new chat" value={text} onChange={(e) => setText(e.target.value)} disabled={busy} />
      <button type="button" disabled={busy || text.trim() === ""} onClick={() => void send()}>Continue</button>{" "}
      <button type="button" className="link" onClick={() => setOpen(false)}>Cancel</button>
    </div>
  );
}
