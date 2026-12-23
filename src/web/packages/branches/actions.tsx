// Under your messages and desk's replies: start a branch from there. The new
// branch opens in this tab (Mod+click: in a pane beside), and the chat you
// branched from stays as it is. When later steps changed files, a small form
// first asks whether the branch keeps the files as they are or rewinds them.
import { useContext, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { forkPoint } from "../../../branches/view.ts";
import { replyText } from "../../../llm/content.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { currentWorkspace } from "../../../workspace/current.ts";
import { deskFetch } from "../../api.ts";
import type { EventActionProps } from "../../slots.tsx";
import { openThreadFrom, TabThreadContext, useStore, type Store } from "../../store.ts";

export type How = "after" | "edit";
// What the files form is asking about: the branch to make, the files
// rewinding would change, and the choice. `stale` once the server said the list moved on.
type Choice = { how: How; beside: boolean; files: string[]; rewind: boolean; stale: boolean };

// An edited message waits in the new branch's composer, from EN's draft key.
function leaveDraft(thread: string, text: string) {
  if (typeof sessionStorage === "undefined") return;
  sessionStorage.setItem(`desk.draft.${thread}`, text);
}

// The first checkpoint after the fork point in the folder the branch starts in:
// a step there may have changed files since. The server picks the same one.
function laterCheckpoint(store: Store, tab: string, at: string, how: How): StoredEvent | undefined {
  const view = store.viewOf(tab);
  const point = forkPoint(view, at, how);
  if ("refused" in point) return undefined;
  const throughIndex = view.findIndex((event) => event.id === point.through);
  const root = store.get().events.get(store.get().threads.get(tab)?.chat ?? tab)?.[0];
  const folder = currentWorkspace([...(root ? [root] : []), ...view.slice(0, throughIndex + 1)]);
  return view.slice(throughIndex + 1).find((event) => {
    if (event.type !== "checkpoint.created") return false;
    const { workspace } = event.data as EventData["checkpoint.created"];
    return (workspace ?? folder) === folder;
  });
}

// The server refuses a branch from a side question's own thread, not from a
// branch that inherited its messages, so the tab decides, not the event's thread.
// The side question's panel shows this message's other actions. A reply with no
// words, a declined one, draws no actions row, so it has no branch button either.
// A workflow's agents and run thread can't be branched either: the chat they work for can.
export function branchKinds(store: Store, tab: string, event: StoredEvent): { isReply: boolean; isOwnersMessage: boolean } {
  const summary = store.get().threads.get(tab);
  const isUnbranchable = summary?.kind === "btw" || summary?.childBy === "workflow";
  if (isUnbranchable) return { isReply: false, isOwnersMessage: false };
  const isReply = event.type === "msg.assistant" && replyText((event.data as EventData["msg.assistant"]).content, "\n\n") !== "";
  const isOwnersMessage = event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;
  return { isReply, isOwnersMessage };
}

// The context menu's items press a message's button through this signal, so
// the files form and a refusal show where the button's own would. Only the
// component inside `scope`, the element the menu was opened on, answers: the
// same message can be open in two panes.
const BRANCH_REQUEST = "desk:branch-request";
type BranchRequest = { scope: Element; event: string; how: How };

export function requestBranch(scope: Element, event: string, how: How): void {
  window.dispatchEvent(new CustomEvent<BranchRequest>(BRANCH_REQUEST, { detail: { scope, event, how } }));
}

export function BranchActions({ event }: EventActionProps) {
  const store = useStore();
  const tab = useContext(TabThreadContext) ?? event.thread;
  // One id per kind of branch: a click repeated after a dropped answer finds the
  // branch it made, while another kind of branch on this message never gets that
  // one back. A made branch gets a fresh id.
  const clientIds = useRef(new Map<How, string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Choice | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const { isReply, isOwnersMessage } = branchKinds(store, tab, event);

  // Attached on every render, so it always calls the latest `start`.
  useEffect(() => {
    const onRequest = (e: Event) => {
      const { scope, event: wanted, how } = (e as CustomEvent<BranchRequest>).detail;
      const isMine = wanted === event.id && root.current !== null && scope.contains(root.current);
      if (isMine) void start(how, false);
    };
    window.addEventListener(BRANCH_REQUEST, onRequest);
    return () => window.removeEventListener(BRANCH_REQUEST, onRequest);
  });
  if (!isReply && !isOwnersMessage) return null;

  // The server rewinds only if the files it would change are still the ones
  // shown; otherwise it answers 412 with the list as it is now.
  async function make(how: How, beside: boolean, rewindFiles?: string[]) {
    const files = rewindFiles ? { files: "rewind", checkpointFiles: rewindFiles } : {};
    const clientId = clientIds.current.get(how) ?? crypto.randomUUID();
    clientIds.current.set(how, clientId);
    const body = JSON.stringify({ at: event.id, how, clientId, ...files });
    const res = await deskFetch(`/api/threads/${tab}/branch`, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (res.status === 412) {
      const changed: string[] = (await res.json()).files;
      return setChoice((now) => now && { ...now, files: changed, stale: true });
    }
    if (!res.ok) throw new Error(await res.text());
    const made = await res.json();
    clientIds.current.delete(how);
    if (made.draft !== undefined) leaveDraft(made.thread, made.draft);
    setChoice(null);
    openThreadFrom({ from: tab, thread: made.thread, beside });
  }

  async function run(step: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }

  async function start(how: How, beside: boolean) {
    if (busy) return;
    const checkpoint = laterCheckpoint(store, tab, event.id, how);
    if (!checkpoint) return run(() => make(how, beside));
    await run(async () => {
      const res = await deskFetch(`/api/threads/${tab}/checkpoints/${checkpoint.id}/changes`);
      if (!res.ok) throw new Error(await res.text());
      const { files }: { files: string[] } = await res.json();
      if (files.length === 0) return make(how, beside);
      setChoice({ how, beside, files, rewind: false, stale: false });
    });
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (choice) void run(() => make(choice.how, choice.beside, choice.rewind ? choice.files : undefined));
  }
  function cancelOnEsc(e: KeyboardEvent) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    setChoice(null);
  }

  const button = (how: How, label: string, tip: string) => (
    <button title={`${tip} This chat stays as it is.`} onClick={(e) => void start(how, e.metaKey || e.ctrlKey)}>{busy ? "Branching…" : label}</button>
  );
  return (
    <div className="msg safety-action" ref={root}>
      {isOwnersMessage && button("edit", "Edit in new branch", "Start a branch that keeps everything above this message and lets you rewrite it.")}
      {isOwnersMessage && button("after", "Retry in new branch", "Start a branch that answers this message again.")}
      {isReply && button("after", "Branch from here", "Start a branch that continues from this reply.")}
      {choice && <FilesForm choice={choice} busy={busy} onChange={setChoice} onCancel={() => setChoice(null)} onSubmit={submit} onKeyDown={cancelOnEsc} />}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

type FormProps = { choice: Choice; busy: boolean; onChange: (choice: Choice) => void; onCancel: () => void; onSubmit: (e: FormEvent) => void; onKeyDown: (e: KeyboardEvent) => void };

// File names come from the workspace, so they show as plain text.
function FilesForm({ choice, busy, onChange, onCancel, onSubmit, onKeyDown }: FormProps) {
  const count = choice.files.length === 1 ? "1 file" : `${choice.files.length} files`;
  return (
    <form className="confirm branch-files" onSubmit={onSubmit} onKeyDown={onKeyDown}>
      {choice.stale && <p className="error">Files changed since this list was shown. Check it again, then branch.</p>}
      <label>
        <input type="radio" name="files" checked={!choice.rewind} autoFocus onChange={() => onChange({ ...choice, rewind: false })} /> Keep files as they are now
      </label>
      <label>
        <input type="radio" name="files" checked={choice.rewind} onChange={() => onChange({ ...choice, rewind: true })} /> Rewind files to this point
        <span> {count}: {choice.files.join(", ")}</span>
      </label>
      {choice.rewind && <p>Files change for this chat and any other chat in the folder.</p>}
      <div className="confirm-actions">
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="submit" disabled={busy}>Branch</button>
      </div>
    </form>
  );
}
