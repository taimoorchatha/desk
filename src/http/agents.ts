// The route behind Settings' "Agents" (docs/spec/acp.md, decision 9): one row
// per agent desk can run a chat on. Switching one on or off is a save of
// settings.json through /api/settings. createCredentialRoutes returns it
// beside its own, as it does the providers routes. A row never holds a path,
// an email, an account id or anything an agent's program printed.
import { builtinAgents } from "../agents/index.ts";
import { missingProgram } from "../agents/profile.ts";
import type { Connection } from "../llm/connection.ts";
import { readSettings } from "../settings/file.ts";
import type { Guard } from "./guard.ts";
import { withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
type AgentSwitch = { on?: boolean; path?: string; trustTools?: boolean; deskTools?: boolean };

export type AgentRow = {
  id: string;
  name: string;
  found: boolean;
  // The program desk can't find, by name, so Settings says which to install:
  // Claude Agent needs both claude-agent-acp and claude.
  missing: string | null;
  // Each needs the agent's own program run, as doctor's checks do (decision
  // 10); null until desk has run it, so the page shows nothing, not a guess.
  version: string | null;
  signedIn: boolean | null;
  on: boolean; // the owner's switch; the fake agent is always on
  trustTools: boolean; // the owner lets it run its tools without asking
  deskTools: boolean; // the owner gives it desk's chat tools; on unless turned off
  personalOnly: boolean; // Claude Agent: the page shows why it is off
};

export function createAgentRoutes(deps: { guard: Guard; connection: Connection }) {
  const { guard, connection } = deps;

  // An agent switched off is still looked for, so the owner knows before
  // switching it on whether desk can find it.
  function getAgents(): Response {
    const source = connection.agentSource();
    const switches = (readSettings(source.file).settings.agents ?? {}) as Record<string, AgentSwitch | undefined>;
    const rows: AgentRow[] = builtinAgents(source).map(({ profile, state }) => {
      const setting = switches[profile.id];
      const { on, found, missing: missingWhenOn } = state();
      // state() looks only for an agent that is on; one that is off is looked for here.
      const missing = found ? undefined : (missingWhenOn ?? missingProgram(profile, setting?.path));
      const isOn = on || setting?.on === true;
      return { id: profile.id, name: profile.name, found: missing === undefined, missing: missing ?? null, version: null, signedIn: null, on: isOn, trustTools: setting?.trustTools === true, deskTools: setting?.deskTools !== false, personalOnly: profile.personalOnly === true };
    });
    return Response.json({ agents: rows });
  }

  return {
    "/api/agents": { GET: async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? getAgents()) },
  };
}
