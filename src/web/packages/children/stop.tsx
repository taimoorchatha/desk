// The composer's Stop (docs/spec/child-chats.md, decision 9). While a chat
// under this one runs, Stop opens a menu: stop this chat alone, first and
// what Esc does, or this chat and every chat running under it.
import { useState, useSyncExternalStore } from "react";
import type { Store } from "../../store.ts";
import { descendantsOf } from "./tree.ts";
import "./children.css";

type StopProps = { store: Store; thread: string; post: (path: string, body: unknown) => Promise<boolean> };

export function StopButton({ store, thread, post }: StopProps) {
  const [isOpen, setOpen] = useState(false);
  const runningBelow = () => descendantsOf(store.get().threads.values(), thread).filter((each) => each.running).length;
  const count = useSyncExternalStore((fn) => store.subscribe("threads", fn), runningBelow, runningBelow);
  const path = `/api/threads/${thread}/stop`;

  function stop(body: { children?: true }) {
    setOpen(false);
    void post(path, body);
  }

  if (count === 0) return <button onClick={() => stop({})}>Stop</button>;
  const others = count === 1 ? "its 1 running chat" : `its ${count} running chats`;
  return (
    <>
      <button aria-haspopup="menu" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>Stop</button>
      {isOpen && (
        <div className="stop-menu" role="menu">
          <button role="menuitem" autoFocus onClick={() => stop({})}>Stop this chat</button>
          <button role="menuitem" onClick={() => stop({ children: true })}>Stop this chat and {others}</button>
        </div>
      )}
    </>
  );
}
