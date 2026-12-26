// Which folders' skills and agent profiles the sandbox protects: the parts of
// every folder trust.json marks trusted. Moved out of index.ts unchanged.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { config } from "../config.ts";
import { isInside, realish } from "../tools/paths.ts";

// A trusted folder's skills and agent profiles can reach a system prompt once
// the owner approves them, so no chat may change them, or the files beside an
// approved SKILL.md that it tells the model to run (#120; m5a.md review 2, 5).
// Only tightens: the owner edits them by hand. On Linux bwrap protects only
// paths that exist, so there a command can still create a missing folder; the
// file tools refuse it everywhere, and a new skill still needs approval.
export const TRUSTED_FOLDER_PARTS = [".claude/skills", ".agents/skills", ".claude/agents"];

// The folders trust.json marks trusted, read leniently because only
// protection uses this: the strict reader trusts nothing when the file has a
// key it doesn't know (an owner's note, a newer desk's field), which would
// switch the protection off while the approvals wait to come back once the
// file is fixed. undefined when it isn't JSON with a folders list at all.
export function trustedFolders(): string[] | undefined {
  const file = join(config.home, "trust.json");
  if (!existsSync(file)) return [];
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const folders = (json as { folders?: unknown } | null)?.folders;
  if (!Array.isArray(folders)) return undefined;
  const found: string[] = [];
  for (const entry of folders) {
    const hasFolder = typeof entry?.folder === "string" && isAbsolute(entry.folder);
    if (hasFolder && entry.trusted === true) found.push(entry.folder);
  }
  return found;
}

export function partsOf(folders: string[]): string[] {
  const found: string[] = [];
  for (const folder of folders) {
    for (const part of TRUSTED_FOLDER_PARTS) {
      const path = join(folder, part);
      found.push(path);
      // The repository decides where a link leads: one to ~/.ssh would be
      // bound readable into chats on Linux, one to / would stop every write.
      // So a part that links out is protected only as the link itself; the
      // scan and agent profiles already skip what links out of the folder.
      // A link loop must not stop every write everywhere either.
      try {
        const real = realish(path);
        const realFolder = realish(folder);
        const staysInside = isInside(realFolder, real) && real !== realFolder;
        if (staysInside) found.push(real);
      } catch {}
    }
  }
  return [...new Set(found)];
}

// Every trusted folder's parts; none while trust.json can't be read at all
// (isProtected and trustedSkillFoldersIn cover that case).
export function trustedSkillFolders(): string[] {
  return partsOf(trustedFolders() ?? []);
}

// Only the trusted parts inside a policy's own folders. Elsewhere both
// sandboxes refuse every write already, while on Linux each part would be
// bound readable over the home cover, opening another project's skills (and
// .env files there) to every chat, and on macOS each adds rules to every
// command's start-up. While trust.json can't be read, the policy's own
// folders are protected as if trusted, the safe side, until it is fixed.
export function trustedSkillFoldersIn(roots: string[]): string[] {
  const folders = trustedFolders();
  if (folders === undefined) return partsOf(roots);
  return partsOf(folders).filter((path) => roots.some((root) => isInside(root, path)));
}
