// "Skills run without asking" in Settings → Guard rails (the owner's request
// of 2026-12-23, #120): the `skills` section of permissions.json. On by
// default, matching desk's own row for the skill tool in rules.ts; off, the
// skill tool asks like any tool without a row. Off only tightens, so the
// switch is read the safe way round: a section desk can't read asks.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { PermissionRule } from "../types.ts";
import { loadRules } from "./rules.ts";

// Strict, so a misspelt key is reported instead of silently doing nothing.
export const skillsSection = z.strictObject({ runWithoutAsking: z.boolean().optional() });

// The rest of the file belongs to rules.ts, so only `skills` is checked here.
const ownerFile = z.object({ skills: skillsSection.optional() });

// Whether the skill tool runs without asking. Never throws: a file or
// section desk can't read asks, and says why.
export function loadSkillsSwitch(file: string): { runWithoutAsking: boolean; problem?: string } {
  if (!existsSync(file)) return { runWithoutAsking: true };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { runWithoutAsking: false, problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = ownerFile.safeParse(json);
  if (!parsed.success) return { runWithoutAsking: false, problem: `${file}: ${z.prettifyError(parsed.error)}` };
  return { runWithoutAsking: parsed.data.skills?.runWithoutAsking !== false };
}

// The rules every call is decided by after desk's own rows: the switch's ask
// row while it is off, then the owner's file, so an owner rule on the skill
// tool decides it either way. Throws when the file is broken, as loadRules does.
export function ownerRulesWithSwitches(file: string): PermissionRule[] {
  const rules = loadRules(file);
  if (loadSkillsSwitch(file).runWithoutAsking) return rules;
  return [{ tool: "skill", effect: "ask" }, ...rules];
}
