// The thread list: desk's name, New thread, every thread with its marks, a
// Settings link and desk's version.
import { Logo } from "../../logo.tsx";
import { Slot, type ThreadsPanelProps } from "../../slots.tsx";
import { useThreadLabel, useThreads, type Store } from "../../store.ts";
import { NewThread } from "./new-thread.tsx";
import "./sidebar.css";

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
            <a href={`#t-${thread.id}`} onClick={(e) => onThreadClick?.(thread.id, e)}>
              <ThreadLabel store={store} id={thread.id} />
              {thread.workspace && <span className="thread-folder" title={thread.workspace}>{folderName(thread.workspace)}</span>}
            </a>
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

function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

// Its own component, so each row's label hears only its own thread.
function ThreadLabel({ store, id }: { store: Store; id: string }) {
  return useThreadLabel(store, id);
}
