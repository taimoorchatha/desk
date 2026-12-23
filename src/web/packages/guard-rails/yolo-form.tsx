// YOLO's switches, edited here: the owner's guarded route writes them to
// permissions.json (a version is kept each time), so a chat can't reach them.
// The fields shown are the ones the route sends back; alwaysAsk is edited in
// the file, because its rows are the owner's own words.
import { useState } from "react";
import { SettingRow } from "../settings/row.tsx";
import { type YoloFields, saveYolo } from "./state.ts";

const SWITCHES = [
  { name: "available", label: "A chat can turn YOLO on" },
  { name: "network", label: "A chat can turn YOLO + network on" },
  { name: "riskCheck", label: "A risky command still asks under YOLO" },
  { name: "newChats", label: "New chats start in YOLO + network, pinned", warning: "Every chat you start or continue begins without asking before work in its folder, network on, until you set it back to Ask as usual. Shown in red on each chat's YOLO badge." },
  { name: "inDevCheckout", label: "YOLO can run in desk's own source, in dev mode", warning: "Off keeps a model from editing the code desk is running, with nobody watching. On is shown in red on that chat's YOLO badge." },
] as const;

const NUMBERS = [
  { name: "capTokens", label: "Tokens one YOLO session may spend", min: 1 },
  { name: "capTurns", label: "Turns one YOLO session may take on an agent", min: 1 },
  { name: "offAfterClosedMinutes", label: "Minutes YOLO outlasts its closed chat", min: 0 },
  { name: "minFreeGB", label: "GB of free disk YOLO needs", min: 0 },
] as const;

export function YoloForm({ yolo }: { yolo: YoloFields }) {
  const [draft, setDraft] = useState<YoloFields>(yolo);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changes = Object.fromEntries(Object.entries(draft).filter(([name, value]) => value !== yolo[name as keyof YoloFields]));
  const hasChanges = Object.keys(changes).length > 0;

  async function save() {
    // One at a time: a second click while desk answers would write again.
    if (isSaving) return;
    setIsSaving(true);
    try {
      await saveYolo(changes);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
    setIsSaving(false);
  }

  return (
    <div className="yolo-form">
      <h3>YOLO's switches</h3>
      {SWITCHES.map((each) => (
        <SettingRow key={each.name} label={each.label} warning={"warning" in each ? each.warning : undefined}>
          <input type="checkbox" checked={draft[each.name]} onChange={(e) => setDraft({ ...draft, [each.name]: e.target.checked })} />
        </SettingRow>
      ))}
      {NUMBERS.map((each) => (
        <SettingRow key={each.name} label={each.label}>
          <input type="number" min={each.min} value={draft[each.name]} onChange={(e) => setDraft({ ...draft, [each.name]: Number(e.target.value) })} />
        </SettingRow>
      ))}
      <div className="settings-actions">
        <button disabled={!hasChanges || isSaving} onClick={() => void save()}>Save</button>
        {error && <span className="error">{error}</span>}
      </div>
    </div>
  );
}
