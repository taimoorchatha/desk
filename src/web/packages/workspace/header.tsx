// "Folder: <name>" above a chat, and the panel that moves the chat to another
// folder. The server checks every folder; the panel only offers and posts.
import { useState } from "react";
import { sinceWorkspaceChange } from "../../../workspace/current.ts";
import { deskFetch, postJson } from "../../api.ts";
import { FolderPicker } from "../../folder-picker.tsx";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useRunning, useStore, useThread, useWorkspace } from "../../store.ts";
import "./workspace.css";

type Recent = { path: string; threads: number; problem?: string };

export function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

// `from` is the folder this page shows, so the server refuses the move if
// the chat moved meanwhile, in another tab or by the model.
export function moveChat(thread: string, path: string, from: string, keepRules = false): Promise<unknown> {
  return postJson(`/api/threads/${thread}/workspace`, { path, from, keepRules });
}

export function FolderHeader({ thread }: ChatHeaderProps) {
  const store = useStore();
  const workspace = useWorkspace(store, thread);
  const running = useRunning(store, thread);
  const [focused, setFocused] = useState(false);
  // The panel's recent folders; null while it is closed.
  const [recent, setRecent] = useState<Recent[] | null>(null);
  // A thread from before M2 has no folder to show or change.
  if (!workspace) return null;
  async function open() {
    setRecent([]);
    const res = await deskFetch("/api/workspaces").catch(() => null);
    const list: Recent[] = res?.ok ? await res.json() : [];
    // Cancel or a move may have closed the panel while the list was on its way.
    setRecent((now) => (now === null ? null : list));
  }
  const stopFirst = "Stop the reply to change folders";
  return (
    <div className="peer-header workspace-header">
      <span title={workspace} tabIndex={0} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
        Folder: {focused ? workspace : folderName(workspace)}
      </span>
      <button className="link" disabled={running} title={running ? stopFirst : undefined} onClick={() => void open()}>Change</button>
      {running && <span>{stopFirst}</span>}
      {recent && <MovePanel thread={thread} workspace={workspace} running={running} recent={recent} close={() => setRecent(null)} />}
    </div>
  );
}

type PanelProps = { thread: string; workspace: string; running: boolean; recent: Recent[]; close: () => void };

function MovePanel({ thread, workspace, running, recent, close }: PanelProps) {
  const events = useThread(useStore(), thread);
  const [path, setPath] = useState("");
  const [keepRules, setKeepRules] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  // "Always" answers given in this folder; a move drops them unless kept.
  const rules = sinceWorkspaceChange(events).filter((event) => event.type === "perm.rule").length;
  async function move() {
    setMoving(true);
    try {
      await moveChat(thread, path, workspace, keepRules);
      close();
    } catch (err) {
      setError(String(err));
      setMoving(false);
    }
  }
  return (
    <div className="workspace-panel">
      <ul>
        {recent.filter((folder) => folder.path !== workspace).map((folder) => (
          <li key={folder.path}>
            <button className="link" disabled={folder.problem !== undefined} onClick={() => setPath(folder.path)}>{folder.path}</button>{" "}
            {folder.problem ?? `${folder.threads} ${folder.threads === 1 ? "chat" : "chats"}`}
          </li>
        ))}
      </ul>
      <FolderPicker label="Other folder…" value={path} placeholder="/absolute, ~/home or relative/path" browseFrom={workspace} onChange={setPath} />
      {rules > 0 && (
        <label>
          <input type="checkbox" checked={keepRules} onChange={(e) => setKeepRules(e.target.checked)} /> Keep this chat's "Always" answers ({rules})
        </label>
      )}
      <p className="notice">Everything this chat has read comes along.</p>
      <button disabled={running || moving || path.trim() === ""} onClick={() => void move()}>Move</button>
      <button onClick={close}>Cancel</button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
