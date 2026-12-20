// What each desk feature tells a new chat about itself (docs/spec/awareness.md).
// Each note lives in its own UI package's folder and registers here, in one
// list, as tools do in builtinTools. A note goes with its package: turned off
// in settings.json, the package's note is left out of new chats.
import type { YoloSetting } from "../permissions/rules.ts";
import { sandboxStatus } from "../sandbox/index.ts";
import type { Settings } from "../settings/file.ts";
import { activityNote } from "../web/packages/activity/about.ts";
import { branchesNote } from "../web/packages/branches/about.ts";
import { childChatsNote } from "../web/packages/children/about.ts";
import { longChatsNote } from "../web/packages/compaction/about.ts";
import { instructionsNote } from "../web/packages/instructions/about.ts";
import { memoryNote } from "../web/packages/memory/about.ts";
import { observationalMemoryNote } from "../web/packages/observe/about.ts";
import { otherChatsNote } from "../web/packages/peers/about.ts";
import { approvalsNote, rewindNote } from "../web/packages/safety/about.ts";
import { settingsNote } from "../web/packages/settings/about.ts";
import { sideQuestionsNote } from "../web/packages/tangents/about.ts";
import { chatsNote } from "../web/packages/threads/about.ts";
import { foldersNote } from "../web/packages/workspace/about.ts";
import { SHOWS_GUARD_RAILS } from "../web/guard-rail-packages.ts";
import { yoloNote } from "../web/packages/yolo/about.ts";

export type FeatureNote = {
  package: string; // the UI package id, as disabledPackages names it
  tools?: string[]; // the note needs at least one of these tools on
  topic: string; // what desk_help is asked for
  line: string; // one line in every new chat's system prompt
  help: string; // the longer how-to desk_help returns
};

export const builtinNotes: FeatureNote[] = [
  chatsNote,
  branchesNote,
  sideQuestionsNote,
  otherChatsNote,
  childChatsNote,
  rewindNote,
  approvalsNote,
  yoloNote,
  foldersNote,
  instructionsNote,
  memoryNote,
  activityNote,
  settingsNote,
  longChatsNote,
  observationalMemoryNote,
];

// As /api/yolo decides it (src/http/yolo.ts): only with the sandbox on and
// permissions.json allowing it. A file desk can't read offers no YOLO.
export function isYoloOffered(loadSetting: () => YoloSetting): boolean {
  const status = sandboxStatus();
  const isSandboxed = "kind" in status && status.kind !== null;
  if (!isSandboxed) return false;
  try {
    return loadSetting().available;
  } catch {
    return false;
  }
}

// The notes a new chat gets: none of a package the owner turned off (the UI
// keeps the guard-rail ones on, so they stay), nor one whose tools are all
// off, nor YOLO's while the owner can't turn it on.
export function activeNotes(settings: Settings, notes: FeatureNote[], isYoloOn: boolean): FeatureNote[] {
  const offPackages = new Set(settings.disabledPackages ?? []);
  for (const id of SHOWS_GUARD_RAILS) offPackages.delete(id);
  const offTools = new Set(settings.disabledTools ?? []);
  return notes.filter((note) => {
    if (offPackages.has(note.package)) return false;
    if (note.package === "yolo" && !isYoloOn) return false;
    // settings.json's "memory": false switches memory off for new chats while the package stays on
    if (note.package === "memory" && settings.memory === false) return false;
    if (!note.tools) return true;
    return note.tools.some((tool) => !offTools.has(tool));
  });
}
