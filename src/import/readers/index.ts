// The one list of readers, in the order the Import screen shows them. A reader
// from a community package is one more entry here, as with builtinTools.
import type { ChatReader } from "../form.ts";
import { chatgptReader } from "./chatgpt.ts";
import { claudeCodeReader } from "./claude-code.ts";
import { codexReader } from "./codex.ts";
import { deskImportReader } from "./desk-import.ts";
import { kiroReader } from "./kiro.ts";
import { ohMyPiReader, piReader } from "./pi.ts";

export const builtinReaders: ChatReader[] = [claudeCodeReader, codexReader, piReader, ohMyPiReader, kiroReader, chatgptReader, deskImportReader];
