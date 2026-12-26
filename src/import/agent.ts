// The agent an imported chat ran on (docs/spec/import.md, decision 10, #142):
// an ACP agent desk knows, by its id, and after a colon one of its named
// agents, as Kiro has them: "kiro", "kiro:<agent-name>". The record keeps the
// source's text as it was; it is read here, where Continue acts on it, and
// any other text starts nothing. Safe for the browser to bundle.
import { agentName } from "../agents/names.ts";

export type RecordAgent = { agent: string; name: string; named?: string };

// A named agent is a file name in the agent's own folder (Kiro's ~/.kiro/agents).
const NAMED_AGENT = /^[A-Za-z0-9][\w.-]{0,99}$/;

export function readRecordAgent(text: string | undefined): RecordAgent | undefined {
  if (text === undefined) return undefined;
  const colon = text.indexOf(":");
  const agent = colon === -1 ? text : text.slice(0, colon);
  const name = agentName(agent);
  if (name === undefined) return undefined;
  if (colon === -1) return { agent, name };
  const named = text.slice(colon + 1);
  if (!NAMED_AGENT.test(named)) return undefined;
  return { agent, name, named };
}
