// One source on Settings, Import: Check shows what would come in, Import
// brings it in with a bar and Cancel, and Undo takes the batch back out of
// sight (docs/spec/import.md, decision 9). The job runs in desk: leaving the
// screen stops only the reading of its progress.
import { useEffect, useRef, useState } from "react";
import { postJson } from "../../api.ts";
import { countText, follow, hideBatch, isRunning, numberText, toImport, type JobProgress, type JobView, type SourceRow } from "./requests.ts";

// Problems and secrets a check lists by name; the counts cover the rest.
const LISTED = 20;

function megabytesText(bytes: number): string {
  return `about ${numberText(Math.max(1, Math.ceil(bytes / 1e6)))} MB`;
}

export function checkLine(progress: JobProgress, flagOnly: boolean): string {
  const { chats, secrets, files } = progress;
  const parts = [`${numberText(chats.new)} new`, `${numberText(chats.same)} already here`];
  if (chats.grown > 0) parts.push(`${numberText(chats.grown)} grew`);
  if (chats.changed > 0) parts.push(`${numberText(chats.changed)} changed`);
  if (chats.unfinished > 0) parts.push(`${numberText(chats.unfinished)} unfinished`);
  parts.push(countText(progress.messages, "message"));
  if (progress.memories.new > 0) parts.push(`${countText(progress.memories.new, "memory", "memories")} new`);
  if (secrets.count > 0) parts.push(`${countText(secrets.count, "secret")} ${flagOnly ? "found, kept as written" : "will be replaced"}`);
  if (files.tooLarge > 0) parts.push(`${countText(files.tooLarge, "file")} too large`);
  parts.push(megabytesText(progress.bytes + files.bytes));
  return parts.join(" · ");
}

// What Import brings in: chats, and the saved memories of a desk-import file.
function importText(progress: JobProgress): string {
  const chats = toImport(progress);
  const memories = progress.memories.new;
  if (memories === 0) return countText(chats, "chat");
  const memoriesText = countText(memories, "memory", "memories");
  return chats === 0 ? memoriesText : `${countText(chats, "chat")} and ${memoriesText}`;
}

function endLine(view: JobView): string {
  const { progress } = view;
  if (progress.status === "failed") return `The import failed: ${progress.error ?? "desk didn't say why"}.`;
  if (progress.status === "cancelled") return `Cancelled after ${countText(progress.written, "message")}. Finished chats stay; import again to finish the rest.`;
  return `Imported ${importText(progress)}.`;
}

export function SourceItem({ source, onImported }: { source: SourceRow; onImported: () => void }) {
  const [path, setPath] = useState("");
  const [flagOnly, setFlagOnly] = useState(false);
  const [view, setView] = useState<JobView | null>(null);
  const [undone, setUndone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isGone = useRef(false);
  useEffect(() => {
    isGone.current = false;
    return () => {
      isGone.current = true;
    };
  }, []);

  const showError = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  async function run(work: () => Promise<unknown>) {
    setError(null);
    await work().catch(showError);
  }

  // Answers once the job has started; its progress is read on in the background.
  async function start(write: boolean) {
    const body = { source: source.id, path: path.trim() || undefined, flagSecrets: write && flagOnly ? true : undefined };
    const { id } = await postJson(write ? "/api/imports/start" : "/api/imports/check", body);
    setUndone(false);
    const followed = follow(id, setView, () => isGone.current);
    void followed.then(() => write && onImported(), showError);
  }

  async function cancel(id: string) {
    setView(await postJson(`/api/imports/jobs/${encodeURIComponent(id)}/cancel`, {}));
  }

  async function undo(batch: string, hidden: boolean) {
    await hideBatch(batch, hidden);
    setUndone(hidden);
    onImported();
  }

  const progress = view?.progress;
  const isBusy = progress !== undefined && isRunning(progress);
  const isChecked = view !== null && !view.write && progress?.status === "done";
  const isWriting = view?.write === true && isBusy;
  const hasEnded = view?.write === true && !isBusy;
  const isFound = source.path !== undefined;
  return (
    <li className="import-source">
      <div className="import-line">
        <strong>{source.name}</strong>
        {isFound && <span className="notice"> · {countText(source.chats ?? 0, "chat")} · {source.path}</span>}
        {!isFound && <input aria-label={`Where ${source.name}'s chats are`} placeholder="path to the export or folder" value={path} onChange={(e) => setPath(e.target.value)} />}
        <button type="button" disabled={isBusy} onClick={() => void run(() => start(false))}>Check</button>
      </div>
      {error && <p className="error">{error}</p>}
      {isBusy && view?.write === false && <p className="notice">Checking…</p>}
      {isChecked && <CheckResult progress={progress} flagOnly={flagOnly} onFlagOnly={setFlagOnly} onImport={() => void run(() => start(true))} />}
      {isWriting && (
        <div className="import-progress">
          <progress value={progress.written} max={Math.max(progress.messages, 1)} />
          <span className="notice">{progress.status === "checking" ? "Reading the source again…" : `${numberText(progress.written)} of ${countText(progress.messages, "message")}`}</span>
          <button type="button" className="link" onClick={() => void run(() => cancel(view.id))}>Cancel</button>
        </div>
      )}
      {hasEnded && (
        <p className="import-done">
          {undone ? "Undone: these chats are out of sight. " : `${endLine(view)} `}
          {!undone && <a href="#imported">Open Imported</a>}{" "}
          <button type="button" className="link" onClick={() => void run(() => undo(view.id, !undone))}>{undone ? "Restore" : "Undo"}</button>
        </p>
      )}
      {hasEnded && flagOnly && <FlaggedSecrets progress={view.progress} />}
    </li>
  );
}

type CheckProps = { progress: JobProgress; flagOnly: boolean; onFlagOnly: (on: boolean) => void; onImport: () => void };

// Problem texts, file names and chat labels come from the source: text only.
function CheckResult({ progress, flagOnly, onFlagOnly, onImport }: CheckProps) {
  const hasNew = toImport(progress) + progress.memories.new > 0;
  const { problems } = progress;
  return (
    <div className="import-check">
      <p>{checkLine(progress, flagOnly)}</p>
      {problems.count > 0 && (
        <details>
          <summary>{countText(problems.count, "problem")} reading the source</summary>
          <ul>
            {problems.first.slice(0, LISTED).map((problem, i) => (
              <li key={i}>{problem.line === undefined ? problem.file : `${problem.file}:${problem.line}`}: {problem.problem}</li>
            ))}
          </ul>
        </details>
      )}
      <label className="import-switch">
        <input type="checkbox" checked={flagOnly} onChange={(e) => onFlagOnly(e.target.checked)} /> Flag secrets only: keep them as written and list them, to redact by hand
      </label>
      {hasNew ? <button type="button" onClick={onImport}>Import {importText(progress)}</button> : <p className="notice">Nothing new to import.</p>}
    </div>
  );
}

// Each match masked by desk, never its value, with the chat it is in.
function FlaggedSecrets({ progress }: { progress: JobProgress }) {
  const { secrets } = progress;
  if (secrets.count === 0) return null;
  return (
    <details className="import-secrets">
      <summary>{countText(secrets.count, "secret")} kept as written</summary>
      <ul>
        {secrets.first.slice(0, LISTED).map((found, i) => (
          <li key={i}>{found.chat}{found.message === undefined ? "" : `, message ${found.message + 1}`}: {found.kind} {found.mask}</li>
        ))}
      </ul>
    </details>
  );
}
