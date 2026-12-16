// The thread list: desk's name, New thread, every thread with its marks, a
// Settings link and desk's version.
import type { EventData, StoredEvent, ThreadSummary } from "../../../types.ts";
import { Logo } from "../../logo.tsx";
import { Slot, type ThreadsPanelProps } from "../../slots.tsx";
import { useThreads, type Store } from "../../store.ts";
import { NewThread } from "./new-thread.tsx";

export function Sidebar({ store, active, defaultWorkspace, version, onThreadClick }: ThreadsPanelProps) {
  const threads = useThreads(store);

  return (
    <nav className="sidebar">
      <div className="brand">
        <Logo />
        <span>desk</span>
      </div>
      <NewThread defaultWorkspace={defaultWorkspace} />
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
