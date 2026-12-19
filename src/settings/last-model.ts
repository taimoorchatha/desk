// The model the owner last picked, in a chat's model picker or the New thread
// panel (docs/spec/new-thread.md, "2026-12-18: the last model picked"). Its own
// small file beside settings.json, not a settings version, so picking a model
// never churns the owner's 50 saved versions. Only the owner's routes write it.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import type { ModelInfo } from "../types.ts";
import type { Defaults } from "./file.ts";

const lastModelSchema = z.object({ model: z.string().min(1).max(200), provider: z.string().min(1).max(50) });

export type LastModel = z.infer<typeof lastModelSchema>;

export function lastModelFile(settingsFile: string): string {
  return join(dirname(settingsFile), "last-model.json");
}

// A missing or hand-broken file is no pick at all.
export function readLastModel(file: string): LastModel | undefined {
  try {
    const result = lastModelSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

// A temp file renamed over the old one, so a crash leaves one pick or the other.
export function writeLastModel(file: string, last: { model: string; provider?: string }): void {
  const pick: LastModel = { model: last.model, provider: providerOf(last) };
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(pick)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

// The pick, if its provider still lists it. `listed` undefined means the list
// didn't answer, so the pick can't be checked and counts as gone.
export function listedPick(last: LastModel | undefined, listed: ModelInfo[] | undefined): LastModel | undefined {
  const isListed = listed?.some((info) => info.id === last?.model && providerOf(info) === last?.provider) ?? false;
  return isListed ? last : undefined;
}

// Settings' defaults with the pick as the model, while the switch is on.
export function withLastModel(defaults: Defaults, last: LastModel | undefined): Defaults {
  if (!defaults.followLastModel || !last) return defaults;
  const provider = last.provider === ANTHROPIC ? undefined : last.provider;
  return { ...defaults, model: last.model, provider };
}
