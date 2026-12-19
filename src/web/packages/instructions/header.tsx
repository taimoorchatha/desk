// One quiet line above a chat naming the instruction files it loaded, and
// "changed since this chat began · Reload" when one differs now (docs/spec/
// memory.md, decisions 4 and 5). Checked when the header opens, never per
// request. Reload is the owner's button; an unapproved file is reviewed first.
import { Fragment, type ReactNode, useEffect, useState } from "react";
import type { InstructionRef } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useRunning, useStore, useWorkspace } from "../../store.ts";
import { instructionsToAsk, InstructionsQuestion, type ToAsk } from "./question.tsx";

type HeaderFile = { path: string; label: string; state: InstructionRef["state"]; reason?: string; changed: boolean; review: boolean };
type Status = { workspace: string; off: boolean; files: HeaderFile[] };
// fromReload: Not now still reloads what is approved, as New thread's Not now
// still starts the chat. From a file's Review, Not now only closes.
type Asking = ToAsk & { fromReload: boolean };

function FileLabel({ file, review }: { file: HeaderFile; review: ReactNode }) {
  if (file.state === "skipped") return <span className="dim">{file.label} (skipped: {file.reason})</span>;
  if (file.state === "cut") return <span title={file.path}>{file.label} (cut)</span>;
  if (file.state === "loaded") return <span title={file.path}>{file.label}</span>;
  return <span className="dim">{file.label} not approved · {review}</span>;
}

export function InstructionsHeader({ thread }: ChatHeaderProps) {
  const store = useStore();
  const workspace = useWorkspace(store, thread);
  const running = useRunning(store, thread);
  const [status, setStatus] = useState<Status | null>(null);
  const [toAsk, setToAsk] = useState<Asking | null>(null);
  const [error, setError] = useState<string | null>(null);
  // From the click until the reload's POST ends, so a double click reloads once.
  const [busy, setBusy] = useState(false);

  async function load() {
    const res = await deskFetch(`/api/threads/${thread}/instructions`).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    const isStatus = typeof body?.workspace === "string" && Array.isArray(body?.files);
    setStatus(isStatus ? body : null);
  }

  // A move to another folder changes what Reload would load.
  useEffect(() => {
    void load();
  }, [thread, workspace]);

  async function reload() {
    setToAsk(null);
    setError(null);
    setBusy(true);
    try {
      await postJson(`/api/threads/${thread}/instructions/reload`, {});
      await load();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  // Of `paths`, a file not approved in its current content is reviewed
  // before it loads; any other unapproved file in the folder isn't asked about.
  async function reviewThenReload(paths: string[], fromReload: boolean) {
    setToAsk(null);
    setBusy(true);
    const listed = paths.length > 0 ? await instructionsToAsk(status?.workspace) : null;
    setBusy(false);
    const files = listed?.files.filter((file) => paths.includes(file.path)) ?? [];
    if (listed && files.length > 0) setToAsk({ workspace: listed.workspace, files, fromReload });
    else await reload();
  }

  if (!status) return null;
  if (status.off) return <div className="peer-header instructions-header">Instructions off</div>;
  if (status.files.length === 0) return null;
  const changed = status.files.filter((file) => file.changed && file.state !== "not approved");
  const toReview = changed.filter((file) => file.review).map((file) => file.path);
  const waitFirst = running ? "Wait for the reply to end" : undefined;

  return (
    <div className="peer-header instructions-header">
      <span>
        Instructions:{" "}
        {status.files.map((file, i) => (
          <Fragment key={file.path}>
            {i > 0 && " · "}
            <FileLabel file={file} review={<button type="button" className="link" disabled={running} title={waitFirst} onClick={() => void reviewThenReload([file.path], false)}>Review</button>} />
          </Fragment>
        ))}
      </span>
      {changed.length > 0 && (
        <span>
          {changed.map((file) => file.label).join(", ")} changed since this chat began ·{" "}
          <button type="button" className="link" disabled={running || busy} title={waitFirst} onClick={() => void reviewThenReload(toReview, true)}>Reload</button>
        </span>
      )}
      {toAsk && <InstructionsQuestion toAsk={toAsk} onUse={() => void reload()} onNotNow={() => (toAsk.fromReload ? void reload() : setToAsk(null))} />}
      {error && <span className="error">{error}</span>}
    </div>
  );
}
