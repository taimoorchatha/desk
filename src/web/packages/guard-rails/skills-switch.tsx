// "Skills run without asking": the owner's guarded route writes it to
// permissions.json (a version is kept each time), so a chat can't reach it.
// On as shipped; off only adds a card, so neither way asks first.
import { useState } from "react";
import { SettingRow } from "../settings/row.tsx";
import { type SkillsFields, saveSkills } from "./state.ts";

const HELP =
  "The skill tool only reads a skill's text and files from the chat's own skill folders, held there by real path, and never hidden files. Off, it asks before each load, as a tool without a rule does. A rule on the skill tool in permissions.json decides it either way.";

export function SkillsSwitch({ skills }: { skills: SkillsFields }) {
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(runWithoutAsking: boolean) {
    // One at a time: a second click while desk answers would write again.
    if (isSaving) return;
    setIsSaving(true);
    try {
      await saveSkills(runWithoutAsking);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
    setIsSaving(false);
  }

  return (
    <div className="skills-switch">
      <SettingRow label="Skills run without asking" help={HELP}>
        <input type="checkbox" checked={skills.runWithoutAsking} disabled={isSaving} onChange={(e) => void save(e.target.checked)} />
      </SettingRow>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
