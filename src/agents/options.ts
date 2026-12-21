// An agent's model and thinking-level choices (ACP session config options,
// categories "model" and "thought_level"), read from what the agent sends when
// it opens a session. The rest of its options stay the agent's own. Kept apart
// from the sessions, which reach the sandbox, so the browser can bundle it.
import type { EventData, StoredEvent } from "../types.ts";

export type AgentChoice = { value: string; name: string };
export type AgentOption = { id: string; name: string; category: "model" | "thought_level"; current: string; values: AgentChoice[] };

const CATEGORIES = new Set(["model", "thought_level"]);
const MAX_TEXT = 200;
const MAX_VALUES = 200;

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;

// A select's values, flat or in groups. Anything malformed is left out.
function choicesOf(raw: unknown): AgentChoice[] {
  if (!Array.isArray(raw)) return [];
  const flat = raw.flatMap((item) => (Array.isArray(item?.options) ? item.options : [item]));
  const choices = flat.filter((item) => isText(item?.value)).map((item) => ({ value: item.value, name: isText(item.name) ? item.name : item.value }));
  return choices.slice(0, MAX_VALUES);
}

// Agent output is validated here, at the boundary: a malformed option is dropped, never trusted.
export function readAgentOptions(configOptions: unknown): AgentOption[] {
  if (!Array.isArray(configOptions)) return [];
  const options: AgentOption[] = [];
  for (const raw of configOptions) {
    const isWanted = isText(raw?.id) && CATEGORIES.has(raw?.category) && isText(raw?.currentValue);
    if (!isWanted) continue;
    const values = choicesOf(raw.options);
    if (values.length === 0) continue;
    options.push({ id: raw.id, name: isText(raw.name) ? raw.name : raw.id, category: raw.category, current: raw.currentValue, values });
  }
  return options;
}

// What the chat's agent last said it offers, from the chat's newest agent.options.
export function latestAgentOptions(events: StoredEvent[], agent: string): AgentOption[] {
  const latest = events.findLast((event) => event.type === "agent.options" && (event.data as EventData["agent.options"]).agent === agent);
  return latest ? (latest.data as EventData["agent.options"]).options : [];
}

// The owner's picks in this chat, the newest per option.
export function agentPicks(events: StoredEvent[]): Record<string, string> {
  const picks: Record<string, string> = {};
  for (const event of events) {
    if (event.type !== "agent.option_set") continue;
    const { configId, value } = event.data as EventData["agent.option_set"];
    picks[configId] = value;
  }
  return picks;
}

// Why a pick can't be saved: the agent must have offered the option and the value.
export function agentOptionRefusal(options: AgentOption[], pick: { configId: string; value: string }): string | undefined {
  const option = options.find((each) => each.id === pick.configId);
  if (!option) return "This chat's agent hasn't offered that choice. Send it a message first, so desk can read what it offers.";
  const isOffered = option.values.some((each) => each.value === pick.value);
  if (!isOffered) return `${option.name} has no choice ${pick.value}.`;
  return undefined;
}

// The value the agent runs on next: the owner's pick, or what it reported.
export function agentChoice(option: AgentOption, picks: Record<string, string>): string {
  return picks[option.id] ?? option.current;
}

// What an agent offered, by the model it was on, from its recent sessions
// (src/agents/remembered.ts), so a new chat can pick before it starts.
export type RememberedOptions = { last: string; byModel: Record<string, AgentOption[]> };

export function modelOptionOf(options: AgentOption[]): AgentOption | undefined {
  return options.find((option) => option.category === "model");
}

// The options a new chat on this model offers: what the agent showed on it,
// or, on a model not seen yet, the model choice alone, since an effort may
// not come with it.
export function optionsForModel(remembered: RememberedOptions, model?: string): AgentOption[] {
  const value = model ?? remembered.last;
  const seen = remembered.byModel[value];
  if (seen) return seen;
  const modelOption = modelOptionOf(remembered.byModel[remembered.last] ?? []);
  return modelOption ? [{ ...modelOption, current: value }] : [];
}
