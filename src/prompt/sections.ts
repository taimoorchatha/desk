// A new chat's system prompt is a list of sections, composed once when the
// chat is created and written into thread.created (docs/spec/memory.md,
// decision 2). A package adds a section by adding it to builtinSections.
import type { Database } from "bun:sqlite";
import { activeNotes, builtinNotes } from "../awareness/notes.ts";
import { awarenessBlock, type ChatFacts } from "../awareness/prompt.ts";
import { instructionsSection } from "../instructions/section.ts";
import { memorySection } from "../memory/section.ts";
import type { Settings } from "../settings/file.ts";
import { skillsSection } from "../skills/section.ts";
import type { EventData } from "../types.ts";

// The new-chat panel's per-chat switches, and Find memories' askAlways.
export type NewChatOptions = { instructions?: false; memory?: false; askAlways?: true };
// ownerSystem: the settings' defaults.system, or the built-in line.
// dataDir: desk's data folder, which holds the owner's AGENTS.md and trust.json.
// db: where saved memories are kept; without it a chat pins no memory index.
// provider: the chat's, absent for Anthropic; a chat on an agent program
// loads no skills, since the agent brings its own.
export type SectionInput = {
  facts: ChatFacts;
  settings: Settings;
  workspace: string;
  options: NewChatOptions;
  ownerSystem: string;
  isYoloOn: boolean;
  dataDir: string;
  db?: Database;
  provider?: string;
};
// pinned: the fields a section adds to thread.created.
export type Section = {
  id: string;
  compose(input: SectionInput): { text: string; pinned?: Partial<EventData["thread.created"]> };
};

const awareness: Section = {
  id: "awareness",
  compose({ facts, settings, options, isYoloOn }) {
    if (settings.awareness === false) return { text: "" };
    const hasHelp = !(settings.disabledTools ?? []).includes("desk_help");
    // A chat started with "Saved memories" unchecked has no memory tools and no
    // index, so it is told no more about memory than a chat with memory off.
    const chatSettings: Settings = options.memory === false ? { ...settings, memory: false } : settings;
    return { text: awarenessBlock(facts, activeNotes(chatSettings, builtinNotes, isYoloOn), hasHelp) };
  },
};

const ownerPrompt: Section = {
  id: "owner",
  compose: ({ ownerSystem }) => ({ text: ownerSystem }),
};

export const builtinSections: Section[] = [awareness, ownerPrompt, instructionsSection, memorySection, skillsSection];

// Sections join with one blank line; an empty one adds nothing.
export function composeSystem(sections: Section[], input: SectionInput) {
  const texts: string[] = [];
  const pinned: Partial<EventData["thread.created"]> = {};
  for (const section of sections) {
    const part = section.compose(input);
    if (part.text !== "") texts.push(part.text);
    Object.assign(pinned, part.pinned);
  }
  return { system: texts.join("\n\n"), pinned };
}
