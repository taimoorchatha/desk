// The models desk can use, fetched once and again whenever a model is
// connected. Kept in the core UI so the connect screen, the thread list and
// the pickers share them without reaching into each other.
import { useEffect, useSyncExternalStore } from "react";
import type { Effort, ModelInfo } from "../types.ts";
import { deskFetch } from "./api.ts";

export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

let models: ModelInfo[] = [];
let asked = false;
const listeners = new Set<() => void>();

export async function refreshModels(): Promise<void> {
  asked = true;
  // Offline or refused, the list stays as it was; "Check again" asks anew.
  const res = await deskFetch("/api/models").catch(() => null);
  if (!res?.ok) return;
  const list = await res.json();
  if (!Array.isArray(list)) return;
  models = list;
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
