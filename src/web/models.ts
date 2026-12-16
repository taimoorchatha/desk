// The models desk can use, fetched once and again whenever a model is
// connected, and the owner's last model and effort, which new threads start
// with. Kept in the core UI so the connect screen, the thread list and the
// pickers share them without reaching into each other.
import { useEffect, useSyncExternalStore } from "react";
import type { Effort, ModelInfo } from "../types.ts";

export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const CHOICE_KEY = "desk.choice";

let models: ModelInfo[] = [];
let asked = false;
const listeners = new Set<() => void>();

export async function refreshModels(): Promise<void> {
  asked = true;
  // Offline or refused, the list stays as it was; "Check again" asks anew.
  const res = await fetch("/api/models").catch(() => null);
  if (!res?.ok) return;
  const list = await res.json();
  if (!Array.isArray(list)) return;
  models = list;
  // A model that went away, such as the fake one once Claude is connected,
  // is no longer a sensible start for a new thread.
  const { model } = lastChoice();
  if (model && !models.some((each) => each.id === model)) rememberChoice({ model: undefined });
  for (const listener of listeners) listener();
}

export function useModels(): ModelInfo[] {
  useEffect(() => {
    if (!asked) void refreshModels();
  }, []);
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return useSyncExternalStore(subscribe, () => models, () => models);
}

export type Choice = { model?: string; effort?: Effort };

// What was saved by an older desk, or edited by hand, is checked before use.
export function lastChoice(): Choice {
  if (typeof localStorage === "undefined") return {};
  try {
    const saved = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? "{}");
    const choice: Choice = {};
    if (typeof saved.model === "string") choice.model = saved.model;
    if (EFFORTS.includes(saved.effort)) choice.effort = saved.effort;
    return choice;
  } catch {
    return {};
  }
}

export function rememberChoice(change: Choice): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(CHOICE_KEY, JSON.stringify({ ...lastChoice(), ...change }));
}
