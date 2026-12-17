// What the owner can do with a side question: stop it, try it again, copy the
// answer, carry it on as a branch or a subtask, or discard it.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { postJson } from "../../api.ts";
import { CopyButton } from "../../markdown.tsx";
import { openThreadFrom, useThread, type Store } from "../../store.ts";
import { clientIdFor, forgetUnsent } from "./commands.ts";
import { PANEL_ACTION, type PanelActionDetail } from "./keys.ts";
import { showPanel } from "./state.ts";
import { stateOf, turnsOf, type Topic } from "./topics.ts";

type Props = { store: Store; thread: string; topic: Topic; draft: string; onSent: () => void; keepFocus: () => void };

export function TopicActions({ store, thread, topic, draft, onSent, keepFocus }: Props) {
  const own = useThread(store, topic.thread.id);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const id = topic.thread.id;
  const state = stateOf(topic.thread, own);
  const turns = turnsOf(own);
  const lastQuestion = turns.findLast((turn) => turn.who === "you")?.text ?? "";
  const lastAnswer = turns.findLast((turn) => turn.who === "desk")?.text ?? "";

  // Every action removes or replaces the button that was pressed, and focus
  // that falls to <body> lets the next Esc stop the chat; so it stays in the panel.
  async function run(work: () => Promise<unknown>) {
    keepFocus();
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(String(err));
    }
  }

  const stop = () => run(() => postJson(`/api/threads/${id}/stop`, {}));
  const retry = () => run(() => postJson(`/api/threads/${id}/messages`, { text: lastQuestion, clientId: crypto.randomUUID(), delivery: "steer" }));
  // Archiving a topic that still answers is refused, so it is stopped first.
  const discard = () => run(async () => {
    if (state === "answering") await postJson(`/api/threads/${id}/stop`, {});
    await postJson(`/api/threads/${id}/archive`, { archived: true });
  });
  // The follow-up box's words, if any, become the branch's first message.
  // Pressed again while the first press is still sent, it does nothing; pressed
  // again after a failure, it reuses the clientId, so one branch starts, not two.
  const promoting = useRef(false);
  const carryOn = (subtask: boolean) => run(async () => {
    if (promoting.current) return;
    promoting.current = true;
    const text = draft.trim() || undefined;
    const clientId = clientIdFor(`promote:${id}:${subtask}:${text ?? ""}`);
    let branch: string;
    try {
      ({ thread: branch } = await postJson(`/api/threads/${id}/promote`, { text, subtask, clientId }));
    } finally {
      promoting.current = false;
    }
    forgetUnsent();
    onSent();
    if (subtask) showPanel(thread, { topic: branch });
    else openThreadFrom({ from: thread, thread: branch, beside: false });
  });

  // A key does what its button does, once the answer is in.
  useEffect(() => {
    const onAction = (e: Event) => {
      const { thread: target, action } = (e as CustomEvent<PanelActionDetail>).detail;
      if (target !== thread) return;
      if (action === "discard") setConfirming(true);
      if (state !== "answered") return;
      if (action === "copy") void navigator.clipboard.writeText(lastAnswer);
      if (action === "continue") void carryOn(false);
      if (action === "subtask") void carryOn(true);
    };
    window.addEventListener(PANEL_ACTION, onAction);
    return () => window.removeEventListener(PANEL_ACTION, onAction);
  });

  // Enter discards and Esc keeps it; neither reaches the panel's own Esc.
  function answerConfirm(e: KeyboardEvent) {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    setConfirming(false);
    keepFocus();
    if (e.key === "Enter") void discard();
  }

  return (
    <div className="tangent-actions">
      {confirming && <div role="alertdialog" tabIndex={0} ref={(el) => el?.focus()} onKeyDown={answerConfirm}>Discard this side question? Enter / Esc</div>}
      {error && <p className="error">{error}</p>}
      {state === "answering" && <button onClick={stop}>Stop</button>}
      {(state === "stopped" || state === "failed") && <button onClick={retry}>Retry</button>}
      {state === "answered" && <CopyButton text={lastAnswer} />}
      {state === "answered" && <button onClick={() => carryOn(false)}>Continue as a branch</button>}
      {state === "answered" && <button onClick={() => carryOn(true)}>Run as a subtask</button>}
      <button onClick={discard}>Discard</button>
    </div>
  );
}
