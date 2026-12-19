// The one-line question before a chat starts in a folder whose AGENTS.md (or
// CLAUDE.md) the owner hasn't approved in its current content: Use · Review ·
// Not now (docs/spec/memory.md, decision 4). Review shows the text plain,
// never as HTML. The server checks every hash; this only asks and posts.
import { useState } from "react";
import { deskFetch, postJson } from "../../api.ts";
import "./instructions.css";

type AskFile = { path: string; label: string; hash: string; state: "new" | "changed"; bytes: number };
export type ToAsk = { workspace: string; files: AskFile[] };
type Reviewed = { label: string; text: string };

// The files a new chat in this folder would point at instead of loading, or
// null when there is nothing to ask. A listing that fails asks nothing: the
// chat then starts without them, and the POST reports a bad folder.
export async function instructionsToAsk(workspace?: string): Promise<ToAsk | null> {
  const query = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const listed = await deskFetch(`/api/instructions${query}`)
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  const isListing = typeof listed?.workspace === "string" && Array.isArray(listed?.files);
  if (!isListing) return null;
  const files = (listed.files as (AskFile | { state: "approved" })[]).filter((file): file is AskFile => file.state !== "approved");
  return files.length > 0 ? { workspace: listed.workspace, files } : null;
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`;
}

function questionText(files: AskFile[]): string {
  const names = files.map((file) => file.label).join(", ");
  const isOne = files.length === 1;
  const allChanged = files.every((file) => file.state === "changed");
  if (allChanged) return `${names} changed since you approved ${isOne ? "it" : "them"}.`;
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  return `This folder has ${names} (${size(bytes)}). Use ${isOne ? "it" : "them"} in chats here?`;
}

export function InstructionsQuestion({ toAsk, onUse, onNotNow }: { toAsk: ToAsk; onUse: () => void; onNotNow: () => void }) {
  const [reviewed, setReviewed] = useState<Reviewed[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const allChanged = toAsk.files.every((file) => file.state === "changed");

  // Each hash is the one listed; a file changed since is refused by the server.
  async function use() {
    setBusy(true);
    try {
      for (const file of toAsk.files) await postJson("/api/instructions/approve", { workspace: toAsk.workspace, path: file.path, hash: file.hash });
      onUse();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function review() {
    if (reviewed) return setReviewed(null);
    const texts: Reviewed[] = [];
    for (const file of toAsk.files) {
      const query = `workspace=${encodeURIComponent(toAsk.workspace)}&path=${encodeURIComponent(file.path)}`;
      const res = await deskFetch(`/api/instructions/file?${query}`).catch(() => null);
      const text = res?.ok ? (await res.json()).text : "desk couldn't read this file now.";
      texts.push({ label: file.label, text: String(text) });
    }
    setReviewed(texts);
  }

  return (
    <div className="iq" role="group" aria-label="Project instructions">
      <p>
        {questionText(toAsk.files)}{" "}
        <button type="button" className="link iq-use" disabled={busy} onClick={() => void use()}>{allChanged ? "Use the new one" : "Use"}</button>
        {" · "}
        <button type="button" className="link" aria-expanded={reviewed !== null} onClick={() => void review()}>Review</button>
        {" · "}
        <button type="button" className="link" disabled={busy} onClick={onNotNow}>Not now</button>
      </p>
      {reviewed?.map((file) => (
        <figure key={file.label} className="iq-file">
          <figcaption>{file.label}</figcaption>
          <pre>{file.text}</pre>
        </figure>
      ))}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
