// "Appearance" in Settings: System, Light, Dark and any theme a package
// contributes to the `theme` slot. The choice stays in this browser
// (localStorage), because a phone and a desktop often want different themes.
import { SettingRow } from "./row.tsx";
import { BUILT_IN_THEMES, chooseTheme, contributedThemes, useChosenTheme } from "../../theme.ts";

export function AppearanceSection() {
  const choice = useChosenTheme();
  const themes = [...BUILT_IN_THEMES, ...contributedThemes()];
  return (
    <section className="settings-section">
      <h2>Appearance</h2>
      <p className="notice">Kept in this browser only. System follows your device's light or dark setting.</p>
      {themes.map((theme) => (
        <SettingRow key={theme.id} label={theme.title}>
          <input type="radio" name="theme" checked={choice === theme.id} onChange={() => chooseTheme(theme.id)} />
        </SettingRow>
      ))}
    </section>
  );
}
