// desk_help: the longer how-to of a desk feature, on demand, so the system
// prompt stays short. It reads only the notes packages registered, and per
// call the files that turn them off, as the routes read them.
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { loadYoloSetting } from "../permissions/rules.ts";
import { readSettings } from "../settings/file.ts";
import type { ToolDef, ToolResult } from "../types.ts";
import { activeNotes, builtinNotes, type FeatureNote, isYoloOffered } from "./notes.ts";

const helpInput = z.object({ topic: z.string().max(200).optional() });
type HelpInput = z.infer<typeof helpInput>;

// A package the owner turned off after this chat began has no help either.
function notesNow(): FeatureNote[] {
  const settings = readSettings(join(config.home, "settings.json")).settings;
  const isYoloOn = isYoloOffered(() => loadYoloSetting(join(config.home, "permissions.json")));
  return activeNotes(settings, builtinNotes, isYoloOn);
}

function topicsOf(notes: FeatureNote[]): string {
  return notes.map((note) => note.topic).join(", ");
}

function listing(notes: FeatureNote[]): string {
  const lines = notes.map((note) => `- ${note.line}`);
  return `desk's features. Call desk_help with one of these topics for how it works: ${topicsOf(notes)}.\n${lines.join("\n")}`;
}

function helpFor(asked: string, notes: FeatureNote[]): ToolResult {
  const note = notes.find((each) => each.topic === asked.trim().toLowerCase());
  if (!note) return { output: `desk has no help on "${asked}". The topics: ${topicsOf(notes)}.`, isError: true };
  return { output: `${note.line}\n\n${note.help}` };
}

// The description is pinned in every new chat, so it names no topic: the
// system prompt lists the features that were on when the chat began.
export const deskHelpTool: ToolDef<HelpInput> = {
  name: "desk_help",
  description:
    "How one of desk's features works: desk is the harness you run in. Use it when the owner asks how something " +
    "in desk works or how to do it. With no topic it lists the features that are on.",
  inputSchema: {
    type: "object",
    properties: { topic: { type: "string", description: "One of the topics; leave it out to list them" } },
  },
  parse(input) {
    const result = helpInput.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "read",
  parallel: true,
  title: (input) => (input.topic ? `desk help on ${input.topic}` : "desk help"),
  async run(input) {
    const notes = notesNow();
    if (!input.topic?.trim()) return { output: listing(notes) };
    return helpFor(input.topic, notes);
  },
};
