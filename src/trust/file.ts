// The owner's trust file, $DESK_HOME/trust.json: which files of which folders
// the owner approved, each pinned by the sha256 of its exact content, so a
// changed file is unapproved again until the owner looks. Only the owner's
// guarded routes write it. It sits in desk's hidden data folder, so no tool or
// command can read or write it (docs/spec/memory.md, 4).
// m5a's skills trust shares the file: its per-folder `trusted` switch sits
// beside the approved files, and every write here keeps it (docs/spec/m5a.md).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { realish } from "../tools/paths.ts";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
// "__proto__" is refused because assigning it as a key changes nothing.
const filePath = z.string().refine((path) => path !== "" && !isAbsolute(path) && path !== "__proto__", "must be a path from the folder");

// Strict, so a key desk doesn't know makes the whole file trust nothing
// rather than be half-understood.
const folderEntry = z.strictObject({
  folder: z.string().refine(isAbsolute, "must be an absolute path"),
  trusted: z.boolean().optional(),
  files: z.record(filePath, sha256),
});

const trustSchema = z
  .strictObject({ folders: z.array(folderEntry) })
  .refine((trust) => new Set(trust.folders.map((entry) => entry.folder)).size === trust.folders.length, "a folder is listed twice");

export type Trust = z.infer<typeof trustSchema>;

// A broken file trusts nothing and says why; it never throws, so a chat
// still starts (without the files) and the owner sees the problem.
export function readTrust(file: string): { trust: Trust; problem?: string } {
  if (!existsSync(file)) return { trust: { folders: [] } };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { trust: { folders: [] }, problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const result = trustSchema.safeParse(json);
  if (!result.success) return { trust: { folders: [] }, problem: `${file}: ${z.prettifyError(result.error)}` };
  return { trust: result.data };
}

// An entry matches one exact real path, never a subfolder, so approving
// ~/code approves nothing in a repo cloned inside it.
function entryFor(trust: Trust, folder: string) {
  const real = realish(folder);
  return trust.folders.find((entry) => entry.folder === real);
}

// Whether the owner trusted this exact folder, so its skills reach the
// system prompt by name (docs/spec/m5a.md). A broken file trusts nothing.
export function isFolderTrusted(file: string, folder: string): boolean {
  return entryFor(readTrust(file).trust, folder)?.trusted === true;
}

// Each approved file's hash, by its path from the folder.
export function approvedFiles(file: string, folder: string): Map<string, string> {
  const entry = entryFor(readTrust(file).trust, folder);
  return new Map(Object.entries(entry?.files ?? {}));
}

// A broken file throws and is left alone, so a write never drops what the
// owner wrote: the owner fixes or deletes it first.
function change(file: string, edit: (trust: Trust) => void): void {
  const { trust, problem } = readTrust(file);
  if (problem) throw new Error(`Nothing was written: ${problem}`);
  edit(trust);
  const isEmpty = (entry: Trust["folders"][number]) => entry.trusted === undefined && Object.keys(entry.files).length === 0;
  trust.folders = trust.folders.filter((entry) => !isEmpty(entry));
  // Checked before it is written, so desk never puts a file in place that
  // would read back as trusting nothing.
  trustSchema.parse(trust);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Swapped in whole, so a crash leaves either the old file or the new one.
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(trust, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

export function approveFile(file: string, folder: string, path: string, hash: string): void {
  filePath.parse(path);
  change(file, (trust) => {
    const entry = entryFor(trust, folder);
    if (entry) entry.files[path] = hash;
    else trust.folders.push({ folder: realish(folder), files: { [path]: hash } });
  });
}

// m5a's "Trust this workspace" (#120). Off removes the switch, so an entry
// left with no approved files goes; approved files stay, since each is a
// separate decision, and count again only once the folder is trusted again.
export function setFolderTrusted(file: string, folder: string, trusted: boolean): void {
  change(file, (trust) => {
    const entry = entryFor(trust, folder);
    if (entry && trusted) entry.trusted = true;
    else if (entry) delete entry.trusted;
    else if (trusted) trust.folders.push({ folder: realish(folder), trusted: true, files: {} });
  });
}

// Without a path, every approved file of the folder is forgotten; m5a's
// `trusted` switch stays, since it is a separate decision.
export function forgetFiles(file: string, folder: string, path?: string): void {
  change(file, (trust) => {
    const entry = entryFor(trust, folder);
    if (!entry) return;
    if (path === undefined) entry.files = {};
    else delete entry.files[path];
  });
}
