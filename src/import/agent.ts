// The agent an imported chat ran on (docs/spec/import.md, decision 10, #142):
// an ACP agent desk knows, by its id, and after a colon one of its named
// agents, as Kiro has them: "kiro", "kiro:<agent-name>". The record keeps the
// source's text as it was; it is read here, where Continue acts on it, and
// any other text starts nothing. Safe for the browser to bundle.
import { agentName } from "../agents/names.ts";

export type RecordAgent = { agent: string; name: string; named?: string };

// A named agent is the name the agent gave it, as "Code Reviewer": Kiro, like
// the Amazon Q CLI it came from, puts no rule on names. desk shows it (React
// escapes it) and hands it to Kiro as a JSON field on session/new
// (src/agents/profiles/kiro.ts), so this refuses just what no name should
// hold, and a leading "-", which would read as a flag anywhere it met a
// command line.
const MAX_NAMED = 100;

function isNamedAgent(named: string): boolean {
  const isBlank = named.trim() === "";
  const isTooLong = named.length > MAX_NAMED;
  const isPathLike = named === "." || named === ".." || named.includes("/") || named.includes("\\");
  const hasControl = /\p{Cc}/u.test(named);
  const isFlagLike = named.startsWith("-");
  return !isBlank && !isTooLong && !isPathLike && !hasControl && !isFlagLike;
}

export function readRecordAgent(text: string | undefined): RecordAgent | undefined {
  if (text === undefined) return undefined;
  const colon = text.indexOf(":");
  const agent = colon === -1 ? text : text.slice(0, colon);
  const name = agentName(agent);
  if (name === undefined) return undefined;
  if (colon === -1) return { agent, name };
  const named = text.slice(colon + 1);
  if (!isNamedAgent(named)) return undefined;
  return { agent, name, named };
}
