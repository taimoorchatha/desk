// The options each agent offered, by model, kept in a small file beside
// settings.json, as last-model.json is. A new chat's panel offers them before
// the chat's agent has opened a session. Only a cache: each chat's own choices
// live in its log, and a missing or hand-broken file is no memory at all.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type AgentOption, modelOptionOf, type RememberedOptions } from "./options.ts";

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
  writeFileSync(temp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}
