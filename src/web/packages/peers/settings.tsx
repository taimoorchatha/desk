// "Work requested by another chat" in Settings: globally, and for each
// workspace a chat works in. Only the owner's answer here changes it.
import { useEffect, useState } from "react";
import { announceGuardRailsChanged, deskFetch } from "../../api.ts";
import { useStore, useThreads } from "../../store.ts";
import { SettingRow } from "../settings/row.tsx";

type Mode = "ask" | "own_rules";
type Setting = { mode: Mode; workspaces: Record<string, Mode> };

const MODES: [Mode, string][] = [
  ["ask", "Ask me"],
  ["own_rules", "Use the chat's own rules"],
];

export function PeerSetting() {
  const store = useStore();
  const threads = useThreads(store);
  const [setting, setSetting] = useState<Setting | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    const res = await deskFetch("/api/settings/peers");
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    setSetting(await res.json());
    setError(null);
  }
  useEffect(() => {
    void load();
  }, []);

  // "default" on a workspace drops its own setting.
  async function save(mode: string, workspace?: string) {
    const init = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode, workspace }) };
    const res = await deskFetch("/api/settings/peers", init);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    await load();
    // "Use the chat's own rules" loosens a guard rail and marks no chat, so the
    // badge is the only sign of it (principle 6).
    announceGuardRailsChanged();
  }

  const used = threads.map((thread) => thread.workspace);
  const workspaces = [...new Set([...used, ...Object.keys(setting?.workspaces ?? {})])].filter((each) => each !== undefined).sort();
  const options = MODES.map(([mode, label]) => <option key={mode} value={mode}>{label}</option>);
  return (
    <section className="settings-section">
      <h2>Work requested by another chat</h2>
      <p className="notice">
        What a chat does when another chat's message asks it to write a file or run a command. "Use the chat's own rules" applies
        only to messages from the same workspace: a message from another workspace always asks you first.
      </p>
      {error && <p className="error">{error}</p>}
      {setting && (
        <>
          <SettingRow label="Every workspace">
            <select value={setting.mode} onChange={(e) => void save(e.target.value)}>{options}</select>
          </SettingRow>
          {workspaces.map((workspace) => (
            <SettingRow key={workspace} label={workspace}>
              <select value={setting.workspaces[workspace] ?? "default"} onChange={(e) => void save(e.target.value, workspace)}>
                <option value="default">Same as every workspace</option>
                {options}
              </select>
            </SettingRow>
          ))}
        </>
      )}
    </section>
  );
}
