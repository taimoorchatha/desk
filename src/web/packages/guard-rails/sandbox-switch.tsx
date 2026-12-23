// "Run commands in the sandbox": the owner's guarded route writes it to
// permissions.json (a version is kept each time), so a chat can't reach it.
// Turning it off asks first, in words that say what it exposes. Programs
// started after the change follow it; one already running restarts under it
// on its next use, which the row's help says.
import { useState } from "react";
import { SettingRow } from "../settings/row.tsx";
import { type SandboxFields, saveSandbox } from "./state.ts";

const WARNING =
  "Off, every command a chat runs runs as you, with your whole account: every file in your home folder (SSH keys, .env files, other projects), the network, and desk's own files, permissions.json included. YOLO stops until it's back on. A red banner shows on every page while it's off.";
const RESTART =
  "It applies to commands started from now on. An agent (Claude Code, Codex, Kiro), a local connector or the agent's browser that is running now restarts under it on its next use, and stops after a few idle minutes; until then the red banner stays up and YOLO stays paused. Restart desk to apply it to everything at once.";

export function SandboxSwitch({ sandbox }: { sandbox: SandboxFields }) {
  const [isAsking, setIsAsking] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(on: boolean) {
    // One at a time: a second click while desk answers would write again.
    if (isSaving) return;
    setIsSaving(true);
    setIsAsking(false);
    try {
      await saveSandbox(on);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
    setIsSaving(false);
  }

  function flip(on: boolean) {
    if (!on) return setIsAsking(true);
    // Ticked again while asking: the owner changed their mind, and it is still on.
    if (isAsking) return setIsAsking(false);
    void save(true);
  }

  return (
    <div className="sandbox-switch">
      <SettingRow label="Run commands in the sandbox" help={RESTART} warning={WARNING}>
        <input type="checkbox" checked={sandbox.on && !isAsking} disabled={isSaving} onChange={(e) => flip(e.target.checked)} />
      </SettingRow>
      {isAsking && (
        <p role="alert">
          Turn the sandbox off? Every command a chat runs will run as you, able to read and change every file in your home folder (SSH keys and .env files too), use the network, and edit desk's own permissions.json, until you turn it back on.{" "}
          <button disabled={isSaving} onClick={() => void save(false)}>Yes, turn it off</button>{" "}
          <button disabled={isSaving} onClick={() => setIsAsking(false)}>Cancel</button>
        </p>
      )}
      {sandbox.shellOff && <p className="notice">desk was started with DESK_UNSANDBOXED=1, so commands run with no sandbox this run whatever this says.</p>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
