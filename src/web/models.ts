// The models desk can use, fetched once and again whenever a model is
// connected. Kept in the core UI so the connect screen, the thread list and
// the pickers share them without reaching into each other.
import { useEffect, useSyncExternalStore } from "react";
import { agentName } from "../agents/names.ts";
import type { EndpointStatus } from "../llm/connection.ts";
import { providerOf } from "../llm/providers.ts";
import type { Effort, EventData, ModelInfo, StoredEvent } from "../types.ts";
import { deskFetch } from "./api.ts";

export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

// What /api/providers answers: the kinds Settings can add, and each provider
// the owner has added, with its state. A key is never part of it, only hasKey.
export type Preset = { kind: string; name: string; address: string | null; key: "required" | "optional" | "none" | "signin"; untested: boolean };
export type Providers = { presets: Preset[]; endpoints: EndpointStatus[] };

let models: ModelInfo[] = [];
let asked = false;
let providers: Providers | null = null;
let askedProviders = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// The fresh list, or null when it couldn't be had.
export async function refreshModels(): Promise<ModelInfo[] | null> {
  asked = true;
  // Offline or refused, the list stays as it was; "Check again" asks anew.
  const res = await deskFetch("/api/models").catch(() => null);
  if (!res?.ok) return null;
  const list = await res.json();
  if (!Array.isArray(list)) return null;
  models = list;
  for (const listener of listeners) listener();
  return list;
}

export function useModels(): ModelInfo[] {
  useEffect(() => {
    if (!asked) void refreshModels();
  }, []);
  return useSyncExternalStore(subscribe, () => models, () => models);
}

export async function refreshProviders(): Promise<void> {
  askedProviders = true;
  const res = await deskFetch("/api/providers").catch(() => null);
  if (!res?.ok) return;
  const answer = await res.json();
  if (!Array.isArray(answer?.presets) || !Array.isArray(answer?.endpoints)) return;
  providers = answer;
  for (const listener of listeners) listener();
}

// null until the first answer, so a page can tell "none added" from "not known yet".
export function useProviders(): Providers | null {
  useEffect(() => {
    if (!askedProviders) void refreshProviders();
  }, []);
  return useSyncExternalStore(subscribe, () => providers, () => providers);
}

const isClaude = (model: { provider?: string }) => (model.provider ?? "anthropic") === "anthropic";

// What a select's option holds for a model. Claude's stay the bare id, as they
// always were; another provider's lead with the endpoint id, because two
// servers can list the same id.
export function modelValue(model: { id: string; provider?: string }): string {
  return isClaude(model) ? model.id : `${model.provider}/${model.id}`;
}

// The agent a chat runs on, if it does. Before the replay reaches the chat's
// first event it has no provider yet, and so no agent.
export function agentOfChat(events: StoredEvent[]): string | undefined {
  const created = events.find((event) => event.type === "thread.created");
  return created && agentName(providerOf(created.data as EventData["thread.created"]));
}

// An endpoint that was removed still has a name: its kind's, since its id is the kind and a number.
export function providerName(id: string, providers: Providers | null): string {
  if (id === "anthropic") return "Anthropic";
  if (id === AGENTS_GROUP) return "Agents";
  // An agent is its own model and names itself, so the picker's button has no
  // provider tag: "Kiro", not "Kiro Agent", which doubles for "Claude Agent".
  if (agentName(id)) return "";
  const added = providers?.endpoints.find((endpoint) => endpoint.id === id);
  const ofKind = providers?.presets.find((preset) => preset.kind === id.replace(/-\d+$/, ""));
  return added?.name ?? ofKind?.name ?? id;
}

// OpenAI asks that ChatGPT's models say they run on the plan, and the picker's
// group name is the only place for it (docs/spec/chatgpt.md, decision 7).
export function groupLabel(provider: string, name: string): string {
  if (provider === AGENTS_GROUP || agentName(provider)) return "Agents";
  return provider === "chatgpt" ? `${name} · Using ChatGPT plan` : name;
}

// desk lists the fake model only when nothing else works, so a model from
// another provider means a provider does.
export const hasProviderModel = (list: ModelInfo[]) => list.some((model) => !isClaude(model));

// Every agent sits in one group, "Agents" (docs/spec/acp.md, decision 9). A chat
// pinned to an agent names the group by it, so the picker doesn't grey the
// group out; its other agents are greyed row by row.
const AGENTS_GROUP = "agents";

// Models grouped by provider in the order the list gives them, the pinned one first.
export function groupByProvider(list: ModelInfo[], pinned?: string): { provider: string; models: ModelInfo[] }[] {
  const groups = new Map<string, ModelInfo[]>();
  const agentsKey = pinned !== undefined && agentName(pinned) ? pinned : AGENTS_GROUP;
  for (const model of list) {
    const provider = model.provider ?? "anthropic";
    const key = agentName(provider) ? agentsKey : provider;
    groups.set(key, [...(groups.get(key) ?? []), model]);
  }
  const all = [...groups].map(([provider, models]) => ({ provider, models }));
  return [...all.filter((group) => group.provider === pinned), ...all.filter((group) => group.provider !== pinned)];
}

function contextSize(tokens: number): string {
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M context` : `${Math.round(tokens / 1000)}k context`;
}

// What the picker says a model can do. Claude's abilities are known, so it gets none.
export function modelBadges(model: ModelInfo): string[] {
  if (isClaude(model)) return [];
  const toolBadge = { prompted: "weak at tools", none: "no tools", unknown: "tools unknown" }[model.tools as string];
  const badges = [toolBadge, model.vision && "images", model.thinking && "thinking", model.contextWindow >= 1000 && contextSize(model.contextWindow)];
  return badges.filter((badge): badge is string => typeof badge === "string");
}
