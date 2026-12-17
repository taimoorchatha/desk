// "N files changed while YOLO was on": the list the checkpoint route gives
// against the session's first checkpoint, with the files that run code first.
import { useState } from "react";
import { deskFetch } from "../../api.ts";
import { runsCode, runsCodeFirst } from "./runs-code.ts";

export type Changes = { files: string[]; workspace: string; current: boolean };

// The checkpoint's folder, when this chat has moved away from it since (which also ends YOLO).
export const folderOf = (changes: Changes) => (changes.current === false ? changes.workspace : null);

export function OtherFolder({ folder }: { folder: string | null }) {
  if (folder === null) return null;
  return <p>These files are in {folder}, which this chat no longer works in.</p>;
}

export async function checkpointChanges(thread: string, checkpoint: string): Promise<Changes> {
  const res = await deskFetch(`/api/threads/${thread}/checkpoints/${checkpoint}/changes`).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export function ChangedFiles({ thread, checkpoint }: { thread: string; checkpoint: string }) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function show() {
    try {
      const changes = await checkpointChanges(thread, checkpoint);
      setFiles(changes.files);
      setElsewhere(folderOf(changes));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (files === null) {
    return (
      <>
        <button className="link" onClick={() => void show()}>Show files changed while YOLO was on</button>
        {error && <span className="error"> {error}</span>}
      </>
    );
  }
  const count = files.length === 1 ? "1 file" : `${files.length} files`;
  // File names come from the workspace, so they show as plain text.
  return (
    <div>
      <OtherFolder folder={elsewhere} />
      {count} changed while YOLO was on{files.length > 0 && ":"}
      <ul>
        {runsCodeFirst(files).map((file) => (
          <li key={file}><code>{file}</code>{runsCode(file) && <strong> runs code</strong>}</li>
        ))}
      </ul>
    </div>
  );
}
