// A subtask in the panel: what it is doing, the asks that wait for you, and,
// when it ends, its report with the choice of sending it back to the chat.
import { useState } from "react";
import { postJson } from "../../api.ts";
import { Markdown } from "../../markdown.tsx";
import { Slot } from "../../slots.tsx";
import { openThreadFrom, threadLabel, useLive, useThread, type Store } from "../../store.ts";
import { homeOf, pendingAsks, statusOf, stateOf, turnsOf, type Topic } from "./topics.ts";

type Props = { store: Store; thread: string; topic: Topic; keepFocus: () => void };

// "Send result to main", or to the branch it was started from.
function sendLabel(store: Store, thread: string, topic: Topic): string {
  const { threads } = store.get();
  const home = homeOf(threads, topic.thread) ?? thread;
  const isMain = home === (threads.get(home)?.chat ?? home);
  return isMain ? "Send result to main" : `Send result to "${threadLabel(store.get(), home)}"`;
}

export function SubtaskView({ store, thread, topic, keepFocus }: Props) {
  const id = topic.thread.id;
  const own = useThread(store, id);
  useLive(store, id);
  const [error, setError] = useState<string | null>(null);
  const state = stateOf(topic.thread, own);
  const status = statusOf(store, topic);
  const steps = own.filter((event) => event.type === "msg.assistant").length;
  const commands = own.filter((event) => event.type === "tool.started" && (event.data as { kind: string }).kind === "execute").length;
  const report = turnsOf(own).findLast((turn) => turn.who === "desk");

  // The pressed button goes away or is disabled, so the focus stays in the panel.
  async function post(path: string, body: object = {}) {
    keepFocus();
    setError(null);
    try {
      await postJson(`/api/threads/${id}/${path}`, body);
    } catch (err) {
      setError(String(err));
    }
  }

  // Archiving a subtask that still works is refused, so it is stopped first.
  async function discard() {
    if (state === "answering") await post("stop");
    await post("archive", { archived: true });
  }

  return (
    <div className="tangent-body" tabIndex={0}>
      <p className="tangent-asked">{turnsOf(own)[0]?.text}</p>
      {state === "answering" && <p className="notice">Working… step {Math.max(1, steps)} · ran {commands} {commands === 1 ? "command" : "commands"}</p>}
      {pendingAsks(own).map((ask) => <Slot key={ask.id} name="message.renderer" keyedBy="perm.asked" props={{ event: ask, events: own, store }} />)}
      {state !== "answering" && report && <Markdown text={report.text} />}
      {(state === "stopped" || state === "failed") && <p className="notice">The subtask {state === "stopped" ? "was stopped" : "failed"}.</p>}
      {error && <p className="error">{error}</p>}
      <div className="tangent-actions">
        {state === "answering" && <button onClick={() => void post("stop")}>Stop</button>}
        {state === "answered" && <button disabled={status === "result sent"} onClick={() => void post("send-result")}>{status === "result sent" ? "Result sent" : sendLabel(store, thread, topic)}</button>}
        <button onClick={(e) => openThreadFrom({ from: thread, thread: id, beside: e.metaKey || e.ctrlKey })}>Open</button>
        <button onClick={() => void discard()}>Discard</button>
      </div>
    </div>
  );
}
