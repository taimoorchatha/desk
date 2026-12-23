// Skills in Settings (#120, docs/spec/m5a.md BF): the skills desk finds, and
// trusting a folder and approving its skills. The server side is src/skills/
// and src/http/skills.ts.
import { definePackage } from "../../slots.tsx";
import { SkillsSection } from "./settings.tsx";

export const skills = definePackage({
  id: "skills",
  slots: { "settings.section": { id: "skills", title: "Skills", group: "Tools and safety", guardRail: true, render: SkillsSection } },
});
