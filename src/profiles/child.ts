// What a profile makes of a chat a model starts (docs/spec/m5a.md, "A child's
// tools, in one rule"): its tools, model, effort and prompt. A profile can only
// take away: its tools are cut to the parent's pinned ones, and a field that
// would widen what the chat may do is left out with a note. Leaving out is
// the safe direction, so an unknown tool name is dropped, never guessed.
import type Anthropic from "@anthropic-ai/sdk";
import { providerOf } from "../llm/providers.ts";
import { builtinTools } from "../tools/registry.ts";
import type { Effort, ModelInfo } from "../types.ts";
import type { Profile } from "./find.ts";

// Claude Code's tool names, as its agent files write them, and desk's for each.
// Agent (Task in older files) is start_chat, which comes with read_chat.
const CLAUDE_CODE_TOOLS = new Map<string, string[]>([
  ["Read", ["read_file"]],
  ["Write", ["write_file"]],
  ["Edit", ["edit_file"]],
  ["MultiEdit", ["edit_file"]],
  ["Glob", ["list_files"]],
  ["Grep", ["search"]],
  ["Bash", ["run_command"]],
  ["Agent", ["start_chat", "read_chat"]],
  ["Task", ["start_chat", "read_chat"]],
  ["Skill", ["skill"]],
]);
const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const FAMILIES = ["opus", "sonnet", "haiku", "fable"];

export type Shaped = { tools: Anthropic.Tool[]; notes: string[] };

// Desk's names for what the file lists. A pattern such as `Bash(git *)` would
// narrow a tool to some calls, which desk can't do, so the tool is left out.
function deskNames(listed: string[], known: Set<string>, notes: string[]): Set<string> {
  const names = new Set<string>();
  for (const entry of listed) {
    const mapped = CLAUDE_CODE_TOOLS.get(entry) ?? (known.has(entry) ? [entry] : undefined);
    if (entry.includes("(")) notes.push(`left out ${entry}: desk can't limit a tool to some of its calls`);
    else if (!mapped) notes.push(`left out ${entry}: desk has no such tool`);
    else for (const name of mapped) names.add(name);
  }
  return names;
}

// Desk's names for what the file denies. Denying is the safe direction, so a
// pattern such as `Bash(rm *)` takes away the whole tool, and an entry that
// maps to nothing says so instead of passing silently.
function deniedNames(listed: string[], known: Set<string>, notes: string[]): Set<string> {
  const names = new Set<string>();
  for (const entry of listed) {
    const tool = entry.split("(")[0]!.trim();
    const mapped = CLAUDE_CODE_TOOLS.get(tool) ?? (known.has(tool) ? [tool] : undefined);
    if (!mapped) {
      notes.push(`couldn't take away ${entry}: desk has no such tool`);
      continue;
    }
    if (tool !== entry) notes.push(`took away all of ${tool} for ${entry}: desk can't take away only some of a tool's calls`);
    for (const name of mapped) names.add(name);
  }
  return names;
}

// From the profile's tools (or all the parent's), only those the parent has
// pinned, less the disallowed ones; `plan` keeps only those that change nothing.
export function shapeTools(profile: Profile, parentTools: Anthropic.Tool[]): Shaped {
  const notes: string[] = [];
  const parentNames = new Set(parentTools.map((tool) => tool.name));
  const known = new Set([...parentNames, ...builtinTools.map((tool) => tool.name)]);
  const wanted = profile.tools ? deskNames(profile.tools, known, notes) : parentNames;
  const notInParent = [...wanted].filter((name) => !parentNames.has(name));
  if (notInParent.length > 0) notes.push(`left out ${notInParent.join(", ")}: the chat that started this one doesn't have it`);
  const disallowed = deniedNames(profile.disallowedTools ?? [], known, notes);
  const changesNothing = new Set(builtinTools.filter((tool) => tool.parallel === true).map((tool) => tool.name));
  const isPlan = profile.permissionMode === "plan";
  const kept = parentTools.filter((tool) => {
    const isWanted = wanted.has(tool.name) && !disallowed.has(tool.name);
    return isWanted && (!isPlan || changesNothing.has(tool.name));
  });
  if (profile.permissionMode && !isPlan) notes.push(`ignored permissionMode ${profile.permissionMode}: only plan applies in desk; the owner's rules decide what asks`);
  return { tools: kept, notes };
}

// A family name means its first model in the list, which the API gives
// newest first. Anything not listed keeps the parent's model, with a note.
export function profileModel(profile: Profile, listed: ModelInfo[] | undefined, provider: string, parentModel: string): { model: string; note?: string } {
  const wanted = profile.model;
  if (!wanted || wanted === "inherit") return { model: parentModel };
  if (!listed) return { model: parentModel, note: `kept this chat's model, not ${wanted}: the model list didn't answer` };
  const onProvider = listed.filter((model) => providerOf(model) === provider);
  const isFamily = FAMILIES.includes(wanted);
  const found = isFamily ? onProvider.find((model) => model.id.includes(wanted)) : onProvider.find((model) => model.id === wanted);
  if (!found) return { model: parentModel, note: `kept this chat's model, not ${wanted}: ${provider} doesn't list it` };
  return { model: found.id };
}

export function profileEffort(profile: Profile): { effort?: Effort; note?: string } {
  const wanted = profile.effort;
  if (!wanted) return {};
  const effort = EFFORTS.find((each) => each === wanted);
  if (!effort) return { note: `ignored effort ${wanted}: it isn't one of ${EFFORTS.join(", ")}` };
  return { effort };
}

// The profile's body follows desk's prompt, so the chat keeps what desk says
// about its folder, tools and rules, and takes its role from the profile.
export function profileSection(profile: Profile): string {
  if (profile.prompt === "") return "";
  return `\n\n# Agent profile: ${profile.name}\n\nThe chat that started you named the agent profile "${profile.name}" (${profile.path}). It sets your role:\n\n${profile.prompt}`;
}
