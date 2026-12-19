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
  const [toAsk, setToAsk] = useState<ToAsk | null>(null);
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

  // A file not approved in its current content is reviewed before it loads.
  async function reviewThenReload() {
    setBusy(true);
    const ask = await instructionsToAsk(status?.workspace);
    setBusy(false);
    if (ask) setToAsk(ask);
    else await reload();
  }

  if (!status) return null;
  if (status.off) return <div className="peer-header instructions-header">Instructions off</div>;
  if (status.files.length === 0) return null;
  const changed = status.files.filter((file) => file.changed && file.state !== "not approved");
  const waitFirst = running ? "Wait for the reply to end" : undefined;

  return (
    <div className="peer-header instructions-header">
      <span>
        Instructions:{" "}
        {status.files.map((file, i) => (
          <Fragment key={file.path}>
            {i > 0 && " · "}
            <FileLabel file={file} review={<button type="button" className="link" disabled={running} title={waitFirst} onClick={() => void reviewThenReload()}>Review</button>} />
          </Fragment>
        ))}
      </span>
      {changed.length > 0 && (
        <span>
          {changed.map((file) => file.label).join(", ")} changed since this chat began ·{" "}
          <button type="button" className="link" disabled={running || busy} title={waitFirst} onClick={() => void reviewThenReload()}>Reload</button>
        </span>
      )}
      {toAsk && <InstructionsQuestion toAsk={toAsk} onUse={() => void reload()} onNotNow={() => setToAsk(null)} />}
      {error && <span className="error">{error}</span>}
    </div>
  );
}
