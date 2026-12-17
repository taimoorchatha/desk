// The top of the panel: which topic this is, a way to step through the chat's
// topics, the discarded ones, and close.
import { useState } from "react";
import { postJson } from "../../api.ts";
import { threadLabel, type Store } from "../../store.ts";
import { closePanel, showPanel } from "./state.ts";
import { topicsOf, type Topic } from "./topics.ts";

// Closing hands the caret back to the chat's message box, which sits in the same pane.
export function closeToComposer(from: Element, thread: string): void {
  const pane = from.closest("[data-pane]");
  closePanel(thread);
  pane?.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus();
}

type Props = { store: Store; thread: string; topics: Topic[]; topic: Topic | undefined };

function Discarded({ store, thread }: { store: Store; thread: string }) {
  const discarded = topicsOf(store, thread, true);
  async function restore(topic: Topic) {
    await postJson(`/api/threads/${topic.thread.id}/archive`, { archived: false });
    showPanel(thread, { topic: topic.thread.id });
  }
  return (
    <ul className="tangent-discarded">
      {discarded.map((topic) => (
        <li key={topic.thread.id}>
          {threadLabel(store.get(), topic.thread.id)} <button onClick={() => void restore(topic)}>Restore</button>
        </li>
      ))}
    </ul>
  );
}

export function PanelHeader({ store, thread, topics, topic }: Props) {
  const [showDiscarded, setShowDiscarded] = useState(false);
  const at = topics.findIndex((each) => each === topic);
  const count = topicsOf(store, thread, true).length;
  const title = topic?.kind === "subtask" ? `Subtask: ${threadLabel(store.get(), topic.thread.id)}` : "By the way";
  const stepTo = (next: number) => showPanel(thread, { topic: topics[next]!.thread.id });
  return (
    <header>
      <strong>{title}</strong>
      {topics.length > 1 && (
        <span>
          <button aria-label="Previous topic" disabled={at <= 0} onClick={() => stepTo(at - 1)}>‹</button>
          {at + 1} of {topics.length}
          <button aria-label="Next topic" disabled={at >= topics.length - 1} onClick={() => stepTo(at + 1)}>›</button>
        </span>
      )}
      {count > 0 && <button aria-expanded={showDiscarded} onClick={() => setShowDiscarded(!showDiscarded)}>Show discarded ({count})</button>}
      <button aria-label="Close" onClick={(e) => closeToComposer(e.currentTarget, thread)}>×</button>
      {showDiscarded && <Discarded store={store} thread={thread} />}
    </header>
  );
}
