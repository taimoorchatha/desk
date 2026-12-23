// The options each agent offered, by model, kept in a small file beside
// settings.json, as last-model.json is. A new chat's panel offers them before
// the chat's agent has opened a session. Only a cache: each chat's own choices
// live in its log, and a missing or hand-broken file is no memory at all.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { EventData } from "../types.ts";
import { type AgentOption, agentOptionRefusal, modelOptionOf, optionsForModel, type RememberedOptions } from "./options.ts";

const MAX_MODELS = 50;
const text = z.string().min(1).max(200);
const optionSchema = z.object({
  id: text,
  name: text,
  category: z.enum(["model", "thought_level"]),
  current: text,
  values: z.array(z.object({ value: text, name: text })).max(200),
});
const fileSchema = z.record(text, z.object({ last: text, byModel: z.record(text, z.array(optionSchema).max(20)) }));

export function rememberedFile(settingsFile: string): string {
  return join(dirname(settingsFile), "agent-options.json");
}

export function readRemembered(file: string): Record<string, RememberedOptions> {
  try {
    const result = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return result.success ? result.data : {};
  } catch {
    return {};
  }
}

// Kept under the model the agent was on; the newest models first, capped.
export function rememberOptions(file: string, agent: string, options: AgentOption[]): void {
  const model = modelOptionOf(options)?.current;
  if (!model) return;
  const all = readRemembered(file);
  const others = Object.entries(all[agent]?.byModel ?? {}).filter(([value]) => value !== model);
  const byModel = Object.fromEntries([[model, options], ...others].slice(0, MAX_MODELS));
  all[agent] = { last: model, byModel };
  const temp = `${file}.tmp`;
  // Best effort: the turn that offered these never waits on its cache.
  try {
    writeFileSync(temp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    console.error(`desk couldn't remember ${agent}'s options in ${file}:`, error);
  }
}

export type AgentStart = { type: "agent.options"; data: EventData["agent.options"] } | { type: "agent.option_set"; data: EventData["agent.option_set"] };

// A new chat on an agent starts with what the agent last offered on the
// picked model, so its composer shows them at once, and a pick for each,
// which reaches the agent before its first prompt. A provider with nothing
// remembered, such as a model's, starts with none.
export function agentStart(file: string, provider: string | undefined, picks: Record<string, string> | undefined): AgentStart[] | string {
  const remembered = provider ? readRemembered(file)[provider] : undefined;
  if (!remembered) return picks && Object.keys(picks).length > 0 ? "This chat's agent hasn't offered any choices yet." : [];
  const modelId = modelOptionOf(remembered.byModel[remembered.last] ?? [])?.id;
  const options = optionsForModel(remembered, modelId ? picks?.[modelId] : undefined);
  // What the panel didn't pick is what the owner last ran on this model, so the chat runs on what its composer shows.
  const chosen = { ...Object.fromEntries(options.map((option) => [option.id, option.current])), ...picks };
  const picked: AgentStart[] = [];
  for (const [configId, value] of Object.entries(chosen)) {
    const refused = agentOptionRefusal(options, { configId, value });
    if (refused) return refused;
    // Every pick is written: a new session starts on the agent's own defaults, not on what it showed last.
    picked.push({ type: "agent.option_set", data: { configId, value } });
  }
  return [{ type: "agent.options", data: { agent: provider!, options } }, ...picked];
}
