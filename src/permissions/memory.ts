// Memory's switch: the `memory` section of permissions.json (docs/spec/memory.md,
// decision 7), the folders, by real path, where a chat's memory saves skip
// the owner's card and are kept unreviewed. Only Settings → Memory sets it,
// through the owner's writer in file.ts; src/memory/consent.ts reads it here.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { loadRules } from "./rules.ts";

// Strict, so a misspelt key is reported instead of silently doing nothing.
const memorySection = z.strictObject({ saveWithoutAsking: z.array(z.string().startsWith("/")).optional() });

// The rest of the file belongs to rules.ts, so only `memory` is checked here.
const memoryOwnerFile = z.object({ memory: memorySection.optional() });

// Never throws: a missing, broken or unreadable file or section lists no
// folder, so every save asks, and says why.
export function loadMemorySwitch(file: string): { saveWithoutAsking: string[]; problem?: string } {
  if (!existsSync(file)) return { saveWithoutAsking: [] };
  // Settings won't save over a file the rest of desk refuses, so a folder left
  // listed there could not be turned off: it reads off until the whole file is
  // readable again, as the terminal does.
  try {
    loadRules(file);
  } catch (err) {
    return { saveWithoutAsking: [], problem: err instanceof Error ? err.message : String(err) };
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { saveWithoutAsking: [], problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = memoryOwnerFile.safeParse(json);
  if (!parsed.success) return { saveWithoutAsking: [], problem: `${file}: ${z.prettifyError(parsed.error)}` };
  return { saveWithoutAsking: parsed.data.memory?.saveWithoutAsking ?? [] };
}
