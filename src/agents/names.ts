// Each agent's id, which a chat on it has as its provider, and the name the
// owner sees (docs/spec/acp.md, decision 1). Kept apart from the profiles,
// which reach the sandbox and the file system, so code the browser bundles
// (src/peers/seam.ts) and the settings schema can tell an agent chat by its
// provider. test/agents/names.test.ts keeps it in step with the profiles.
export const AGENT_NAMES: Record<string, string> = {
  kiro: "Kiro",
  codex: "Codex",
  "claude-code": "Claude Agent",
  fake: "Fake agent", // DESK_AGENT_FAKE, dev mode only (src/agents/fake.ts)
};

// The agent's name when this provider is an agent, switched on or not.
export function agentName(provider: string | undefined): string | undefined {
  const isAgent = provider !== undefined && Object.hasOwn(AGENT_NAMES, provider);
  return isAgent ? AGENT_NAMES[provider] : undefined;
}
