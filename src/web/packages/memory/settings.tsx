// Settings → Memory (docs/spec/memory.md, decision 10, which observational-
// memory.md decision 9 keeps): your instructions, the approved instruction
// files, the memories chats start with, and at the bottom the two switches
// that leave either layer out of new chats (settings.json's `instructions`
// and `memory`, decision 1).
import { useEffect, useState } from "react";
import { deskFetch } from "../../api.ts";
import { SettingRow } from "../settings/row.tsx";
import { ApprovedFolders, YourInstructions } from "./instructions.tsx";
import { MemoryList } from "./list.tsx";
import "./memory.css";

type Switches = { instructions?: boolean; memory?: boolean };

export function MemorySection() {
  const [file, setFile] = useState<Switches | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function send(init?: RequestInit) {
    const res = await deskFetch("/api/settings", init).catch(() => null);
    if (!res?.ok) return setError(res ? await res.text() : "Can't reach desk. Is it running?");
    setFile((await res.json()).file ?? {});
    setError(null);
  }
  useEffect(() => {
    void send();
  }, []);

  // Only this key is sent; the server keeps every other top-level key as it is.
  function choose(key: keyof Switches, isOn: boolean) {
    void send({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: { [key]: isOn } }) });
  }

  const isMemoryOff = file?.memory === false;
  return (
    <section className="settings-section memory-settings">
      <h2>Memory</h2>
      <YourInstructions />
      <ApprovedFolders />
      <h3>Memories</h3>
      {/* Open chats' tools were pinned when they started, so the switch reaches new chats only (decision 1). */}
      {isMemoryOff && <p className="notice">Memory is off: new chats start with no memories and without remember, forget or recall. Chats already open keep theirs.</p>}
      {file && <MemoryList readOnly={isMemoryOff} />}
      <h3>Switches</h3>
      {error && <p className="error">{error}</p>}
      {file && (
        <>
          <SettingRow label="Project instructions" help="Off, new chats load no AGENTS.md or CLAUDE.md, yours included. Chats already open keep theirs.">
            <input type="checkbox" checked={file.instructions !== false} onChange={(e) => choose("instructions", e.target.checked)} />
          </SettingRow>
          <SettingRow label="Saved memories" help="Off, new chats get no memory index and no remember, forget or recall. Chats already open keep theirs.">
            <input type="checkbox" checked={!isMemoryOff} onChange={(e) => choose("memory", e.target.checked)} />
          </SettingRow>
        </>
      )}
    </section>
  );
}
