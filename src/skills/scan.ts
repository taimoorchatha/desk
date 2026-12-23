// Finds the Agent Skills a new chat in a folder can use (docs/spec/m5a.md,
// "Where desk looks, and which wins"): each `<root>/<folder>/SKILL.md` under
// the owner's ~/.claude/skills and ~/.agents/skills, then the chat folder's
// own .claude/skills and .agents/skills. The first root to name a skill wins,
// so the owner's skills beat the repository's and .claude beats .agents.
import { createHash } from "node:crypto";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isInside, readCheckedFile } from "../tools/paths.ts";
import type { SkillRef } from "../types.ts";
import { type FieldValue, parseFrontmatter } from "./frontmatter.ts";

export const MAX_SKILL_BYTES = 256 * 1024;
const MAX_SKILLS = 200;
const MAX_DESCRIPTION = 1536;
// Letters, digits, `.`, `_` and `-`, words joined by single spaces, as Claude Code allows.
const NAME = /^[\p{L}\p{N}._][\p{L}\p{N}._-]*( [\p{L}\p{N}._-]+)*$/u;

export type SkippedSkill = { path: string; reason: string };
type Root = { folder: string; source: SkillRef["source"] };

export function skillRoots(home: string, workspace: string): Root[] {
  return [
    { folder: join(home, ".claude", "skills"), source: "home" },
    { folder: join(home, ".agents", "skills"), source: "home" },
    { folder: join(workspace, ".claude", "skills"), source: "workspace" },
    { folder: join(workspace, ".agents", "skills"), source: "workspace" },
  ];
}

function text(value: FieldValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// Description and when_to_use, joined and cut as Claude Code does, with
// control characters and angle brackets taken out, since the line goes
// into the system prompt. Without either, the body's first line, less any
// heading marks.
function describeSkill(fields: Record<string, FieldValue>, body: string): string {
  const given = [text(fields.description), text(fields.when_to_use)].filter((part) => part !== undefined && part.trim() !== "");
  const firstLine = (body.split("\n").find((line) => line.trim() !== "") ?? "").replace(/^\s*#+\s*/, "");
  const raw = given.length > 0 ? given.join(" ") : firstLine;
  const clean = raw.replace(/[\t\n\r]+/g, " ").replace(/[\p{Cc}<>]/gu, "").replace(/ {2,}/g, " ").trim();
  return clean.slice(0, MAX_DESCRIPTION);
}

function isValidName(name: string): boolean {
  return name.length <= 64 && NAME.test(name);
}

function folderNames(root: string): string[] {
  try {
    if (!statSync(root).isDirectory()) return [];
    return readdirSync(root).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

// One folder's skill, or why it was skipped. undefined: not a skill folder at all.
function readSkill(root: Root, entry: string, workspace: string): SkillRef | SkippedSkill | undefined {
  const path = join(root.folder, entry);
  const skipped = (reason: string): SkippedSkill => ({ path, reason });
  // Claude Code's copy of the owner's claude.ai skills, which desk doesn't read.
  if (entry === "synced") return skipped("Claude Code's synced claude.ai skills");
  if (entry.startsWith("anthropic-skills")) return skipped("a name reserved for Anthropic's skills");
  let folder: string;
  try {
    folder = realpathSync(path);
    if (!statSync(folder).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  // A repository's skill that links out could make any file on the machine its text.
  const leavesWorkspace = root.source === "workspace" && !isInside(workspace, folder);
  if (leavesWorkspace) return skipped("it links outside the chat's folder");
  let skillFile: string;
  try {
    skillFile = realpathSync(join(folder, "SKILL.md"));
  } catch {
    return skipped("no SKILL.md");
  }
  if (!isInside(folder, skillFile)) return skipped("its SKILL.md links outside its folder");
  let bytes: Buffer | undefined;
  try {
    bytes = readCheckedFile(skillFile, MAX_SKILL_BYTES);
  } catch {
    bytes = undefined;
  }
  if (!bytes) return skipped("its SKILL.md isn't a file of at most 256 KB");
  const { fields, body } = parseFrontmatter(bytes.toString("utf8"));
  const name = text(fields.name)?.trim() || entry;
  if (!isValidName(name)) return skipped(`"${name.slice(0, 80)}" isn't a valid skill name`);
  return {
    name,
    description: describeSkill(fields, body),
    source: root.source,
    path: folder,
    hash: createHash("sha256").update(bytes).digest("hex"),
    modelInvocable: fields["disable-model-invocation"] !== true,
  };
}

// Whether a workspace skill's real folder lies inside the real path of the
// chat folder's .claude/skills or .agents/skills, which desk protects once the
// folder is trusted. A skill linked from elsewhere in the repository
// (`.claude/skills/deploy -> ../../tools/deploy`) isn't, so a chat could
// rewrite the scripts beside its SKILL.md: it is never approved. A skills
// folder that is the chat folder itself protects nothing either.
// workspace: the chat folder's real path.
export function isInsideSkillsFolder(workspace: string, skillPath: string): boolean {
  for (const root of [join(workspace, ".claude", "skills"), join(workspace, ".agents", "skills")]) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (realRoot !== workspace && isInside(realRoot, skillPath)) return true;
  }
  return false;
}

// workspace: the chat folder's real path. Folders are read in name order, so
// the same folders always pin the same list.
export function scanSkills(home: string, workspace: string): { skills: SkillRef[]; skipped: SkippedSkill[] } {
  const skills: SkillRef[] = [];
  const skipped: SkippedSkill[] = [];
  for (const root of skillRoots(home, workspace)) {
    for (const entry of folderNames(root.folder)) {
      const found = readSkill(root, entry, workspace);
      if (found === undefined) continue;
      if ("reason" in found) {
        skipped.push(found);
        continue;
      }
      const winner = skills.find((skill) => skill.name === found.name);
      // A workspace that is the home folder finds the same skill twice.
      if (winner?.path === found.path) continue;
      if (winner) {
        skipped.push({ path: found.path, reason: `shadowed by ${winner.name} at ${winner.path}` });
        continue;
      }
      if (skills.length >= MAX_SKILLS) {
        skipped.push({ path: found.path, reason: `over the ${MAX_SKILLS}-skill cap` });
        continue;
      }
      skills.push(found);
    }
  }
  return { skills, skipped };
}
