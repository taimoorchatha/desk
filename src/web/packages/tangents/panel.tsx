// The tangent panel: a chat's side questions and subtasks, shown beside it.
// It has its own input, so Enter in the chat's composer never reaches a topic.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { postJson } from "../../api.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useStore, useThreads, type Store } from "../../store.ts";
import { TopicActions } from "./actions.tsx";
import { useAgentOfChat } from "./agent-chat.ts";
import { AskSelection } from "./ask-selection.tsx";
import { clientIdFor, forgetUnsent, startTopic } from "./commands.ts";
import { closeToComposer, PanelHeader } from "./header.tsx";
import { useQuoteHighlight } from "./highlight.ts";
import { PANEL_ACTION, type PanelActionDetail } from "./keys.ts";
import { quoteOf } from "./quote.ts";
import { focused, showPanel, usePanel } from "./state.ts";
import { SubtaskView } from "./subtask.tsx";
import { TopicView } from "./topic-view.tsx";
import { topicsOf, type Topic } from "./topics.ts";
import "./tangents.css";

const NEW_TOPIC = /^\/btw\s+([\s\S]+)$/;

// Enter sends, as in the chat's composer; Shift+Enter is a new line.
function isSend(e: KeyboardEvent): boolean {
  return e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
}

type InputProps = { thread: string; topic: Topic | undefined; text: string; setText: (text: string) => void };

// A follow-up while the topic still answers waits for the answer instead of
// steering it. With a quote above it, the input asks a new question about that.
function TopicInput({ thread, topic, text, setText }: InputProps) {
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const panel = usePanel(thread);
  useEffect(() => {
    if (!panel.focus) return;
    box.current?.focus();
    focused(thread);
  }, [panel.focus, thread]);

  async function send() {
    const message = text.trim();
    if (!message) return;
    setError(null);
    try {
      const asksNew = NEW_TOPIC.exec(message);
      const quote = panel.quote;
      if (quote || asksNew || !topic) await startTopic("btw", thread, asksNew?.[1] ?? message, quote);
      else await postFollowUp(topic, message);
      setText("");
    } catch (err) {
      setError(String(err));
    }
  }

  const label = panel.quote ? "Ask about this part" : topic ? "Ask a follow-up" : "Ask on the side";
  return (
    <div className="tangent-input">
      {error && <p className="error">{error}</p>}
      {panel.quote && (
        <div className="tangent-quote-draft">
          <blockquote className="tangent-quote">{panel.quote.text}</blockquote>
          <button aria-label="Don't quote this" onClick={() => showPanel(thread, { quote: undefined, focus: true })}>×</button>
        </div>
      )}
      <textarea
        ref={box}
        aria-label={label}
        placeholder={label}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (!isSend(e)) return;
          e.preventDefault();
          void send();
        }}
      />
    </div>
  );
}

async function postFollowUp(topic: Topic, text: string) {
  const delivery = topic.thread.running ? "queue" : "steer";
  await postJson(`/api/threads/${topic.thread.id}/messages`, { text, clientId: clientIdFor(`follow:${topic.thread.id}:${text}`), delivery });
  forgetUnsent();
}

// Panes narrower than this show the panel as a sheet over the messages.
const SHEET_BELOW = 760;

// Docked, the panel lines up with the messages and the composer beside it; as
// a sheet it sits above the composer. Both follow the pane as it is resized.
function usePlacement() {
  const ref = useRef<HTMLElement>(null);
  const [isSheet, setIsSheet] = useState(false);
  useLayoutEffect(() => {
    const panel = ref.current;
    const pane = panel?.parentNode as HTMLElement | null | undefined;
    if (!panel || !pane) return;
    function place() {
      const sheet = pane!.clientWidth < SHEET_BELOW;
      setIsSheet(sheet);
      const messages = pane!.querySelector<HTMLElement>(".messages");
      const composer = pane!.querySelector<HTMLElement>(".composer");
      panel!.style.top = sheet ? "" : `${messages?.offsetTop ?? 0}px`;
      panel!.style.bottom = sheet ? `${composer?.offsetHeight ?? 0}px` : "0";
    }
    place();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    // The composer grows as the owner types and the header as it wraps; the sheet and the docked top follow them.
    for (const watched of [pane, pane.querySelector(".messages"), pane.querySelector(".composer")]) if (watched) observer.observe(watched);
    return () => observer.disconnect();
  }, []);
  return { ref, isSheet };
}

function Panel({ store, thread }: { store: Store; thread: string }) {
  useThreads(store);
  const [draft, setDraft] = useState("");
  const { ref, isSheet } = usePlacement();
  const { topic: shown, quote: asking } = usePanel(thread);
  const topics = topicsOf(store, thread);
  const topic = topics.find((each) => each.thread.id === shown) ?? topics.at(-1);
  // The quote about to be asked, or else the one the shown question asked about.
  const shownQuote = topic?.kind === "btw" ? quoteOf(store.get().events.get(topic.thread.id) ?? []) : undefined;
  useQuoteHighlight(ref, asking ?? shownQuote);
  const at = topics.findIndex((each) => each === topic);
  const keepFocus = () => ref.current?.focus();
  useEffect(() => {
    const onAction = (e: Event) => {
      const { thread: target, action } = (e as CustomEvent<PanelActionDetail>).detail;
      const next = topics[action === "next" ? at + 1 : at - 1];
      if (target === thread && (action === "next" || action === "previous") && next) showPanel(thread, { topic: next.thread.id });
    };
    window.addEventListener(PANEL_ACTION, onAction);
    return () => window.removeEventListener(PANEL_ACTION, onAction);
  });
  // Esc stops a topic that answers, or else closes the panel. Taken here, so ES's Esc never stops the chat.
  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    if (topic?.thread.running) return void postJson(`/api/threads/${topic.thread.id}/stop`, {});
    closeToComposer(e.currentTarget, thread);
  }
  return (
    <aside ref={ref} tabIndex={-1} className={isSheet ? "tangent-panel sheet" : "tangent-panel"} aria-label="Side topics" onKeyDown={onKeyDown}>
      <PanelHeader store={store} thread={thread} topics={topics} topic={topic} />
      {topic?.kind === "btw" && <TopicView store={store} topic={topic} />}
      {topic?.kind === "subtask" && <SubtaskView store={store} thread={thread} topic={topic} keepFocus={keepFocus} />}
      {!topic && <p className="notice">Nothing asked on the side yet.</p>}
      {topic?.kind === "btw" && <TopicActions store={store} thread={thread} topic={topic} draft={draft} onSent={() => setDraft("")} keepFocus={keepFocus} />}
      <TopicInput thread={thread} topic={topic} text={draft} setText={setDraft} />
    </aside>
  );
}

// Closed, it costs one state read and the selection's button, so a chat that
// never opens it pays nothing more.
export function Tangents({ thread }: ChatHeaderProps) {
  const store = useStore();
  const { open } = usePanel(thread);
  const isAgentChat = useAgentOfChat(store, thread) !== undefined;
  if (isAgentChat) return null;
  return (
    <>
      <AskSelection thread={thread} />
      {open && <Panel store={store} thread={thread} />}
    </>
  );
}
