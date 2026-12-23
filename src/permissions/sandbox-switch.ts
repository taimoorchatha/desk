// The sandbox's switch in Settings (the owner's decision of 2026-12-22): the
// `sandbox` section of permissions.json. On by default; off, commands run as
// DESK_UNSANDBOXED=1 runs them. The file is the owner's (no tool or command
// can write it), and the only route that writes it is the owner's guarded
// Settings route, so nothing a model, tool or chat does can turn it off.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { loadRules } from "./rules.ts";

// Strict, so a misspelt key is reported instead of silently doing nothing.
export const sandboxSection = z.strictObject({ on: z.boolean().optional() });

// The rest of the file belongs to rules.ts, so only `sandbox` is checked here.
const ownerFile = z.object({ sandbox: sandboxSection.optional() });

// Whether commands run in the sandbox. Never throws: a file or section desk
// can't read keeps the sandbox on, the safe side, and says why. A file the
// rules can't read can't be written from Settings either, so a sandbox left
// off there could not be turned back on: it reads on until the file is fixed.
export function loadSandboxSwitch(file: string): { on: boolean; problem?: string } {
  if (!existsSync(file)) return { on: true };
  try {
    loadRules(file);
  } catch (err) {
    return { on: true, problem: err instanceof Error ? err.message : String(err) };
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { on: true, problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = ownerFile.safeParse(json);
  if (!parsed.success) return { on: true, problem: `${file}: ${z.prettifyError(parsed.error)}` };
  return { on: parsed.data.sandbox?.on !== false };
}
