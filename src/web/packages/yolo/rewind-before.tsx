// "Rewind files to before YOLO": the confirm step of the rewind package, aimed
// at the session's first checkpoint, with what rewind can't undo said before
// the owner agrees (docs/spec/yolo.md, "How rewind covers a YOLO run").
import { useState } from "react";
import { deskFetch } from "../../api.ts";
import { useStore } from "../../store.ts";
import { checkpointChanges, folderOf, OtherFolder } from "./changed-files.tsx";

const CANT_UNDO = [
  ".env files, and folders a build or install makes again, such as node_modules, dist, build, target and venv",
  "this folder's own .git: commits, branches and stashes",
  "git repositories nested inside this folder",
  "anything outside this folder, such as a daemon that escaped on macOS",
  "anything sent over the network",
];

export function RewindBeforeYolo({ thread, checkpoint }: { thread: string; checkpoint: string }) {
  const store = useStore();
  // The files the rewind would restore, once asked; null while the confirm step is closed.
  const [files, setFiles] = useState<string[] | null>(null);
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    try {
      const changes = await checkpointChanges(thread, checkpoint);
      setFiles(changes.files);
      setElsewhere(folderOf(changes));
      setError(null);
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
      const body = JSON.stringify({ checkpointEventId: checkpoint, files: confirmed });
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
    <div className="safety-action">
      {files === null && <button onClick={() => void confirm()}>Rewind files to before YOLO</button>}
      {files !== null && (
        <div className="confirm">
          <OtherFolder folder={elsewhere} />
          {files.length === 0 ? "No files changed since YOLO began." : "Rewinding restores these files as they were before YOLO:"}
          <ul>
            {files.map((file) => <li key={file}><code>{file}</code></li>)}
          </ul>
          <p>Rewind can't undo:</p>
          <ul>
            {CANT_UNDO.map((gap) => <li key={gap}>{gap}</li>)}
          </ul>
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
