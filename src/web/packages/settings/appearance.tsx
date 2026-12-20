// "Appearance" in Settings: System, Light, Dark and any theme a package
// contributes to the `theme` slot, then the Layout of open chats. Both stay in
// this browser (localStorage), because a phone and a desktop often want
// different ones.
import { useSyncExternalStore } from "react";
import { SettingRow } from "./row.tsx";
import { BUILT_IN_THEMES, chooseTheme, contributedThemes, useChosenTheme } from "../../theme.ts";
import { registeredIds, useRegistry } from "../../slots.tsx";
import { loadMode, saveMode, type LayoutMode } from "../panes/mode.ts";

// The palette's "Layout: list / panes" can change the mode while this section
// shows; saveMode tells this page with "desk-layout-mode" (mode.ts), and another
// tab's change comes as "storage".
function subscribeToMode(onChange: () => void) {
  window.addEventListener("desk-layout-mode", onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener("desk-layout-mode", onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function AppearanceSection() {
  const choice = useChosenTheme();
  const themes = [...BUILT_IN_THEMES, ...contributedThemes()];
  const mode = useSyncExternalStore(subscribeToMode, loadMode, loadMode);
  useRegistry();
  // The list is part of the panes package, so with panes off the choice would change nothing.
  const hasPanes = registeredIds().includes("panes");
  return (
    <section className="settings-section">
      <h2>Appearance</h2>
      <p className="notice">Kept in this browser only. System follows your device's light or dark setting.</p>
      {themes.map((theme) => (
        <SettingRow key={theme.id} label={theme.title}>
          <input type="radio" name="theme" checked={choice === theme.id} onChange={() => chooseTheme(theme.id)} />
        </SettingRow>
      ))}
      {hasPanes && (
        <SettingRow label="Layout" help="Automatic shows open chats as one list of rows below 700 px wide, and as panes above. List shows the list at any width.">
          <select value={mode} onChange={(e) => saveMode(e.target.value as LayoutMode)}>
            <option value="automatic">Automatic</option>
            <option value="panes">Panes</option>
            <option value="list">List</option>
          </select>
        </SettingRow>
      )}
    </section>
  );
}
