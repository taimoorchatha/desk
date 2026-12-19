// Records an attachment line on its message. The file is never opened here: a
// path is only noted, resolved against the import file's folder, and the files
// step copies it later after checking its real path (import.md, decision 8).
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { DeskImportLine, ImportedItem } from "./form.ts";

type Message = Extract<ImportedItem, { kind: "message" }>;
type Attachment = Extract<DeskImportLine, { type: "attachment" }>;

// Returns a problem to show in the dry run, or nothing when it fitted.
export function addAttachment(message: Message | undefined, line: Attachment, folder: string): string | undefined {
  if (!message) return `attachment names message ${line.message}, which this chat doesn't have`;

  const mime = line.mime ?? "application/octet-stream";
  if (line.base64 !== undefined) {
    (message.files ??= []).push({ name: line.name, mime, from: { base64: line.base64 } });
    return;
  }

  const full = resolve(folder, line.path!);
  const fromFolder = relative(folder, full);
  const escapes = fromFolder === ".." || fromFolder.startsWith(`..${sep}`) || isAbsolute(fromFolder);
  const from = escapes ? { missing: line.path! } : { path: full };
  (message.files ??= []).push({ name: line.name, mime, from });
  if (escapes) return `attachment ${line.name} points outside the file's folder, so it is left out`;
}
