// Continue in a new chat with a summary (docs/spec/compaction.md, decision
// 11): the panel that starts one, prefilled with the chat's model, its
// current folder and "<title> (continued)"; the chat header's two lines,
// "Continues <title>" and "Continued in <chat>"; and the new chat's note as
// one collapsed row. Opened from the meter's menu or the overflow row.
import { useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { threadOrder } from "../../../loop/order.ts";
import { threadProvider, threadSettings } from "../../../loop/request.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { FolderPicker } from "../../folder-picker.tsx";
import { WithActions } from "../../hover-actions.tsx";
import { ModelPicker } from "../../model-picker.tsx";
import { modelValue, useModels } from "../../models.ts";
import { type ChatHeaderProps, type MessageRendererProps, Slot } from "../../slots.tsx";
import { type Store, useStore, useThread, useThreadLabel, useWorkspace } from "../../store.ts";
import { formatTokens } from "../yolo/info.ts";
import { costText, planCompact, stopCompact } from "./commands.ts";
import "./continue.css";

// Which chats have the panel open, for every pane that shows them.
const openFor = new Set<string>();
const listeners = new Set<() => void>();
function setOpen(thread: string, isOpen: boolean) {
  if (isOpen) openFor.add(thread);
  else openFor.delete(thread);
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function openContinue(thread: string) {
  setOpen(thread, true);
}

function createdOf(events: StoredEvent[], thread: string): EventData["thread.created"] | undefined {
  return events.find((event) => event.type === "thread.created" && event.thread === thread)?.data as EventData["thread.created"] | undefined;
}

export function ContinueHeader({ thread }: ChatHeaderProps) {
  const store = useStore();
  const events = useThread(store, thread);
  const isOpen = useSyncExternalStore(subscribe, () => openFor.has(thread), () => openFor.has(thread));
  const from = createdOf(events, thread)?.continuesChat?.thread;
  const newest = events.findLast((event) => event.type === "context.summarised");
  const into = (newest?.data as EventData["context.summarised"] | undefined)?.continuedIn;
  const fromLabel = useThreadLabel(store, from ?? "");
  const intoLabel = useThreadLabel(store, into ?? "");
  const lines = (
    <div className="continue-header">
      {from && <span>Continues <a href={`#t-${from}`}>{fromLabel ?? "an earlier chat"}</a></span>}
      {into && <span>Continued in <a href={`#t-${into}`}>{intoLabel ?? "a new chat"}</a></span>}
    </div>
  );
  // The summary has no row of its own in the old chat, so its actions (Redact)
  // hang off the "Continued in" line.
  const withActions = into ? <WithActions className="continue-lines" actions={<Slot name="event.action" props={{ event: newest, events }} />}>{lines}</WithActions> : lines;
  const hasLines = from !== undefined || into !== undefined;
  return (
    <>
      {hasLines && withActions}
      {isOpen && <ContinuePanel thread={thread} />}
    </>
  );
}

function ContinuePanel({ thread }: { thread: string }) {
  const store = useStore();
  const models = useModels();
  const label = useThreadLabel(store, thread) ?? "Chat";
  const folderNow = useWorkspace(store, thread) ?? "";
  // Read once, as the panel opens: the chat is idle while it's open.
  const [view] = useState(() => store.viewOf(thread));
  const [clientId] = useState(() => crypto.randomUUID());
  const ordered = threadOrder(view);
  const [model, setModel] = useState(() => modelValue({ id: threadSettings(ordered).model, provider: threadProvider(ordered) }));
  const [folder, setFolder] = useState(folderNow);
  const [title, setTitle] = useState(`${label} (continued)`);
  const [focus, setFocus] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const plan = planCompact(view);
  const isRefused = "refused" in plan;
  const estimate = isRefused ? plan.refused : `Summarise ≈${formatTokens(plan.inputTokens)} tokens${costText(ordered, plan.inputTokens)}`;

  async function start() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const chosen = models.find((each) => modelValue(each) === model);
    // Claude is what a chat is without a provider, so only another one is named.
    const provider = chosen?.provider === "anthropic" ? undefined : chosen?.provider;
    const body = { clientId, model: chosen?.id, provider, workspace: folder.trim() || undefined, title: title.trim() || undefined, instructions: focus.trim() || undefined };
    try {
      const answer = await postJson(`/api/threads/${thread}/continue`, body);
      setBusy(false);
      if (answer.outcome === "stopped") return;
      setOpen(thread, false);
      location.hash = `#t-${answer.id}`;
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  }

  async function stop() {
    try {
      await stopCompact(thread);
    } catch (err) {
      setError(String(err));
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== "Escape" || busy) return;
    e.preventDefault();
    setOpen(thread, false);
  }

  return (
    <div className="continue-panel" role="dialog" aria-label="Continue in a new chat with a summary" onKeyDown={onKeyDown}>
      <p className="continue-title">Continue in a new chat with a summary</p>
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label>
        Model
        <ModelPicker label="Model" models={models} value={model} block onChange={setModel} />
      </label>
      <FolderPicker label="Folder" value={folder} placeholder={folderNow || "Default folder"} onChange={setFolder} />
      <label>
        Focus (optional)
        <input value={focus} placeholder="What the summary should keep" onChange={(e) => setFocus(e.target.value)} />
      </label>
      <p className="continue-estimate">{busy ? "Writing the summary…" : estimate}</p>
      <div className="continue-actions">
        {busy ? <button onClick={() => void stop()}>Stop</button> : <button disabled={isRefused} onClick={() => void start()}>Start</button>}
        {!busy && <button onClick={() => setOpen(thread, false)}>Cancel</button>}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// The note a continued chat starts with is desk's, not the owner's: one row,
// "Summary of <title>", that opens to the note as plain text.
function ContinuedNote({ event, events, store }: MessageRendererProps) {
  const from = createdOf(events, event.thread)?.continuesChat?.thread;
  if (!from) return null;
  const firstNote = events.find((each) => each.type === "msg.system" && each.thread === event.thread);
  if (firstNote?.id !== event.id) return null;
  return <NoteRow store={store} from={from} event={event} events={events} />;
}

// Its actions offer Redact: the note goes out with every request of the new chat.
function NoteRow({ store, from, event, events }: { store: Store; from: string; event: StoredEvent; events: StoredEvent[] }) {
  const label = useThreadLabel(store, from) ?? "an earlier chat";
  return (
    <WithActions className="msg" actions={<Slot name="event.action" props={{ event, events }} />}>
      <details className="notice continue-note">
        <summary>Summary of {label}</summary>
        <pre>{(event.data as EventData["msg.system"]).text}</pre>
      </details>
    </WithActions>
  );
}

export const continuedNoteRenderer = { type: "msg.system", render: ContinuedNote };
