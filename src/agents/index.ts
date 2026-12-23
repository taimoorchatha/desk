// The agent programs desk can run a chat on (docs/spec/acp.md, decisions 1
// and 6): one list, read the way builtinTools is, with the owner's switches
// from settings.json. Each switch is read as a turn starts, so turning an
// agent off holds from the next message.
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { readSettings } from "../settings/file.ts";
import { devFakeAgent } from "./fake.ts";
import { type AgentProfile, findProgram, missingProgram } from "./profile.ts";
import { claudeAgent } from "./profiles/claude.ts";
import { codex } from "./profiles/codex.ts";
import { kiro } from "./profiles/kiro.ts";
import type { AgentBackend } from "./turn.ts";

export const agentProfiles: AgentProfile[] = [kiro, codex, claudeAgent];

// settings.json's `agents`: a switch per agent, by its id, with the owner's
// own path to its program; and the limits on live processes.
// trustTools: the owner lets the agent run its tools without asking: desk
// answers each of its asks "allow once" unchecked (docs/spec/acp.md, decision 4).
// deskTools: false takes desk's chat tools away from the agent; they are on
// unless the owner turns them off (docs/spec/acp.md, decision 12).
const agentSwitch = z.looseObject({
  on: z.boolean().optional(),
  path: z.string().min(1).max(4096).optional(),
  trustTools: z.boolean().optional(),
  deskTools: z.boolean().optional(),
});
export const agentsSettingSchema = z.looseObject({
  ...Object.fromEntries(agentProfiles.map((profile) => [profile.id, agentSwitch.optional()])),
  maxLive: z.number().int().min(1).max(20).optional(),
  idleMinutes: z.number().positive().max(24 * 60).optional(),
});
type AgentSwitch = { on?: boolean; path?: string; trustTools?: boolean; deskTools?: boolean };
type AgentsSetting = { maxLive?: number; idleMinutes?: number } & Record<string, unknown>;

// file: the settings file, by default desk's own. fakeModel: tests and a
// dev desk with no key run on the fake model, where no real agent runs.
// env: where DESK_AGENT_FAKE is read, by default desk's own environment.
export type AgentSettingsSource = { file?: string; fakeModel?: boolean; env?: Record<string, string | undefined> };

// A broken `agents` section switches every agent off, as a missing one does.
function agentsSetting(source: AgentSettingsSource): AgentsSetting {
  const file = source.file ?? join(config.home, "settings.json");
  const { settings } = readSettings(file);
  const parsed = agentsSettingSchema.safeParse((settings as { agents?: unknown }).agents ?? {});
  return parsed.success ? (parsed.data as AgentsSetting) : {};
}

// Every agent stays off until the owner switches it on (owner, 2026-12-18).
// A dev desk given DESK_AGENT_FAKE lists the fake agent too, on the fake model as well.
export function builtinAgents(source: AgentSettingsSource = {}): AgentBackend[] {
  const fakeModel = source.fakeModel ?? config.forceFakeLlm;
  const fake = devFakeAgent(source.env ?? process.env);
  const real: AgentBackend[] = agentProfiles.map((profile) => ({
    profile,
    state() {
      const setting = agentsSetting(source)[profile.id] as AgentSwitch | undefined;
      const isOn = setting?.on === true && !fakeModel;
      if (!isOn) return { on: false };
      const found = findProgram(profile, setting?.path);
      const trustTools = setting?.trustTools === true;
      const deskTools = setting?.deskTools !== false;
      if (found) return { on: true, found, trustTools, deskTools };
      // Claude Agent's adapter can be found without the claude it runs, so
      // doctor and Settings name the one missing.
      return { on: true, missing: missingProgram(profile, setting?.path), trustTools, deskTools };
    },
  }));
  return fake ? [...real, fake] : real;
}

// Read once, when desk starts its agent sessions.
export function agentLimits(source: AgentSettingsSource = {}): { maxLive?: number; idleMinutes?: number } {
  const { maxLive, idleMinutes } = agentsSetting(source);
  return { maxLive, idleMinutes };
}
