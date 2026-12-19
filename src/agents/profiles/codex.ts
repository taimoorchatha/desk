import { commandFromInput, findOnPath, type AgentProfile } from "../profile.ts";

export const codex: AgentProfile = {
  id: "codex",
  name: "Codex",
  // The ACP organisation's adapter, which runs Codex underneath.
  program: ["codex-acp"],
  argv: (found) => [found.program],
  // NO_BROWSER keeps a sign-in page from opening; read-only is Codex's mode
  // that asks before edits and commands (the real test confirms it).
  env: () => ({ NO_BROWSER: "1", INITIAL_AGENT_MODE: "read-only" }),
  readable: [".codex"],
  // A first guess; the real test finds the exact list. config.toml stays read-only.
  writable: [".codex/sessions", ".codex/log"],
  commandOf: commandFromInput,
  version: (found) => [found.program, "--version"],
  // The sign-in belongs to Codex itself, not to the adapter.
  status: () => [findOnPath("codex") ?? "codex", "login", "status"],
  signIn: "Run `codex login` in a terminal.",
};
