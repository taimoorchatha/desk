// Rewind: each checkpoint, taken before a step that changes files, offers to
// put the workspace's files back as they were. A confirm step lists the files
// that would change, and the rewind restores exactly those or nothing. While
// the rewind runs, the thread's composer waits, so no message starts a reply
// as files are being restored.
import { useContext, useState } from "react";
import type { EventData } from "../../../types.ts";
import { useBranchLabel } from "../../branch-labels.ts";
import { deskFetch } from "../../api.ts";
import { definePackage, registeredIds, type EventActionProps, type MessageRendererProps } from "../../slots.tsx";
import { TabThreadContext, threadLabel, useStore, type Store } from "../../store.ts";

// The parsed JSON of a desk route, or an Error carrying the server's text.
async function call(path: string, init?: RequestInit): Promise<any> {
  const res = await deskFetch(path, init);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

// The chat's other threads that work in the checkpoint's folder: their files change too.
function sharedNames(store: Store, sharedWith: { id: string; title: string }[]): string[] {
  const state = store.get();
  const isChatRoot = (id: string) => state.threads.has(id) && (state.threads.get(id)!.chat ?? id) === id;
  return sharedWith.map((each) => (isChatRoot(each.id) ? "main" : (threadLabel(state, each.id) ?? each.title)));
}

// Among the actions of the step line the checkpoint was taken before (the tool timeline's).
function RewindAction({ event }: EventActionProps) {
  const store = useStore();
  // The files the rewind would restore, once asked; null while the confirm step is closed.
  const [files, setFiles] = useState<string[] | null>(null);
  // The checkpoint's folder, when this chat has moved away from it since.
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  const [shared, setShared] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An inherited checkpoint is stored in the parent, but the tab's thread is
  // the one whose view holds it, so its routes find it and its composer waits.
  const thread = useContext(TabThreadContext) ?? event.thread;
  if (event.type !== "checkpoint.created") return null;

  async function confirm() {
    setError(null);
    try {
      const changes = await call(`/api/threads/${thread}/checkpoints/${event.id}/changes`);
      setFiles(changes.files);
      setElsewhere(changes.current === false ? changes.workspace : null);
      setShared(sharedNames(store, changes.sharedWith ?? []));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  // The server rewinds only if `confirmed` is still exactly what would change;
  // otherwise it answers 412 with the list as it is now, shown for a new confirm.
  async function rewind(confirmed: string[]) {
    setBusy(true);
    setError(null);
    store.hold(thread, "Rewinding files…");
    try {
      const body = JSON.stringify({ checkpointEventId: event.id, files: confirmed });
      const res = await deskFetch(`/api/threads/${thread}/rewind`, { method: "POST", headers: { "content-type": "application/json" }, body });
      if (res.status === 412) {
        setFiles((await res.json()).files);
        setError("Files changed since this list was shown. Check it again, then rewind.");
        return;
      }
      if (!res.ok) throw new Error(await res.text());
      setFiles(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      store.hold(thread, null);
      setBusy(false);
    }
  }

  return (
    <div className="msg safety-action">
      {files === null && <button onClick={() => void confirm()}>Rewind files to before this step</button>}
      {files !== null && (
        <div className="confirm">
          {elsewhere && <p>These files are in {elsewhere}, which this chat no longer works in.</p>}
          {shared.length > 0 && <p>This folder is shared with {shared.join(", ")}; their files change too.</p>}
          {files.length === 0 ? "No files changed since this step." : "Rewinding restores these files as they were before this step:"}
          <ul>
            {files.map((file) => <li key={file}><code>{file}</code></li>)}
          </ul>
          <p>A rewind never touches nested git repos, the folder's own .git, .env files, or folders a build or install makes again (node_modules, dist, build, target, .next, .nuxt, .gradle, .cache, .venv, venv, env, __pycache__, .pytest_cache, .mypy_cache, .tox).</p>
          <div className="confirm-actions">
            {files.length > 0 && <button disabled={busy} onClick={() => void rewind(files)}>Rewind</button>}
            <button disabled={busy} onClick={() => setFiles(null)}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// What the checkpoint couldn't hold stays in view. Its rewind is an action of
// the line of the step it was taken before, logged just ahead of it; with no
// such line, or with the timeline turned off, it shows here.
function CheckpointRow({ event, events, index }: MessageRendererProps) {
  const { skipped = [], skippedCount = skipped.length } = event.data as EventData["checkpoint.created"];
  const more = skippedCount > skipped.length ? ` and ${skippedCount - skipped.length} more` : "";
  const at = index?.position.get(event.id) ?? events.indexOf(event);
  const isTimelineOn = registeredIds().includes("tool-timeline");
  const isOnStepLine = isTimelineOn && events[at - 1]?.type === "tool.started";
  return (
    <>
      {skipped.length > 0 && <div className="msg notice">desk couldn't read {skipped.join(", ")}{more}, so this checkpoint doesn't hold {skippedCount === 1 ? "it" : "them"}.</div>}
      {!isOnStepLine && <RewindAction event={event} events={events} />}
    </>
  );
}

// File names come from the workspace, so they show as plain text.
function Rewound({ event, store }: MessageRendererProps) {
  const { files, forBranch, leftInPlace = [] } = event.data as EventData["checkpoint.restored"];
  // Without this, a branch's rewind reads in its parent as files changing for no reason.
  const branchTitle = useBranchLabel(store, forBranch ?? event.thread);
  const forWhom = forBranch ? ` for branch "${branchTitle}"` : "";
  const count = files.length === 1 ? "1 file was" : `${files.length} files were`;
  const names = files.length > 0 ? `: ${files.join(", ")}` : "";
  const left = leftInPlace.length > 0 ? ` The rewind stopped part-way; ${leftInPlace.join(", ")} may still differ from the checkpoint.` : "";
  return <div className="msg notice">Files rewound{forWhom}; {count} restored{names}.{left}</div>;
}

// File names and git's words come from the workspace, so they show as plain text.
function NoCheckpoint({ event }: MessageRendererProps) {
  const { step, reason } = event.data as EventData["checkpoint.failed"];
  return <div className="msg notice">desk couldn't snapshot the files before step {step}, so this step can't be rewound: {reason}</div>;
}

export const rewind = definePackage({
  id: "rewind",
  slots: {
    "message.renderer": [
      { type: "checkpoint.created", render: CheckpointRow },
      { type: "checkpoint.restored", render: Rewound },
      { type: "checkpoint.failed", render: NoCheckpoint },
    ],
    "event.action": { render: RewindAction },
  },
});
