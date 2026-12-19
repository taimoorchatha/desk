import { realpathSync } from "node:fs";
import { commandFromInput, findOnPath, type AgentProfile } from "../profile.ts";

function ownClaude(): string | undefined {
  const onPath = findOnPath("claude");
  return onPath ? realpathSync(onPath) : undefined;
}

export const claudeAgent: AgentProfile = {
  id: "claude-code",
  name: "Claude Agent",
  // The ACP organisation's adapter, built on Anthropic's Claude Agent SDK.
  program: ["claude-agent-acp"],
  argv: (found) => [found.program],
  // The adapter runs the owner's own claude, signed in with their own account.
  env: () => {
    const env: Record<string, string> = {};
    const claude = ownClaude();
    if (claude) env.CLAUDE_CODE_EXECUTABLE = claude;
    return env;
  },
  readable: [".claude", ".claude.json"],
  // A first guess; the real test finds the exact list. settings.json, skills,
  // agents, hooks and CLAUDE.md stay read-only. So do shell-snapshots, which
  // the owner's own Claude Code sources before every command, and projects,
  // which holds every project's memory and transcripts: writing either would
  // reach the owner's unsandboxed sessions. If the adapter can't run without
  // them, it gets its own config folder instead, never these.
  // statsig is the feature-flag cache the owner's own Claude Code reads.
  writable: [".claude/todos"],
  // "default" asks before edits and commands.
  askingMode: { modeId: "default" },
  commandOf: commandFromInput,
  version: () => [ownClaude() ?? "claude", "--version"],
  minVersion: "2.1.327",
  status: () => [ownClaude() ?? "claude", "auth", "status", "--json"],
  checkName: "claude",
  signIn: "Run `claude` in a terminal, then `/login`.",
  // Anthropic's terms don't let an app offer Claude sign-in to other people.
  personalOnly: true,
};
