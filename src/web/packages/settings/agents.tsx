// "Agents" in Settings (docs/spec/acp.md, decision 9): one row per agent
// program desk can run a chat on, with the owner's switch. Nothing is shown
// that desk doesn't know: no version or sign-in state until the route has one.
import { Fragment, useEffect, useState, type ReactNode } from "react";
import type { AgentRow } from "../../../http/agents.ts";
import { announceGuardRailsChanged, deskFetch } from "../../api.ts";
import { refreshModels } from "../../models.ts";
import { SettingRow } from "./row.tsx";

// The agent's own sign-in, as its profile says it (src/agents/profiles).
const SIGN_IN: Record<string, ReactNode> = {
  kiro: <>Run <code>kiro-cli login</code> in a terminal.</>,
  codex: <>Run <code>codex login</code> in a terminal.</>,
  "claude-code": <>Run <code>claude</code> in a terminal, then <code>/login</code>.</>,
};

const PERSONAL_ONLY_TEXT =
  "Runs your own Claude Code, signed in with your own Claude account, for your own work. Anthropic's terms don't let an app offer Claude sign-in to other people, so desk keeps this off for anyone but you and never turns it on in a desk hosted for others.";

async function readRows(): Promise<AgentRow[]> {
  const res = await deskFetch("/api/agents");
  if (!res.ok) throw new Error(await res.text());
  const answer = await res.json();
  return Array.isArray(answer?.agents) ? answer.agents : [];
}

type Change = { on: boolean } | { trustTools: boolean } | { deskTools: boolean };

// The server replaces `agents` whole, so the owner's other keys in it (a path,
// the limits) are read and sent back with the one switch.
async function saveSwitch(id: string, change: Change): Promise<void> {
  const read = await deskFetch("/api/settings");
  if (!read.ok) throw new Error(await read.text());
  const agents = (await read.json()).file?.agents ?? {};
  const settings = { agents: { ...agents, [id]: { ...agents[id], ...change } } };
  const write = await deskFetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings }) });
  if (!write.ok) throw new Error(await write.text());
}

const DESK_TOOLS_TEXT =
  "The agent can start chats under its chat and read their replies, message your other chats and use your memories, through desk's own tools. Each call shows in the chat and runs as that chat, with your rules and desk's cards, never as you.";

const TRUST_TEXT =
  "No approval cards for this agent: desk answers each of its asks \"allow once\", without your rules, YOLO's risk check or its cap. Its calls still show in the chat, its commands run as desk's do, in the sandbox unless desk runs without one, and Rewind still undoes its file edits. For a chat by chat choice with desk's checks, use YOLO + network instead.";

// The dev fake agent (DESK_AGENT_FAKE) is on for as long as that is set, so a
// switch for it would save a setting that changes nothing.
const FAKE_AGENT_ID = "fake";

function Status({ row }: { row: AgentRow }) {
  if (!row.found) return <> <code>{row.missing}</code> not found. Install it and sign in in a terminal, then reopen Settings.</>;
  if (row.signedIn === false) return <> Not signed in. {SIGN_IN[row.id]}</>;
  return null;
}

// What desk knows of the agent, on one line under its name.
function factsOf(row: AgentRow): string {
  const facts = [
    row.personalOnly ? "personal use only" : "",
    row.found && row.version ? row.version : "",
    row.found && row.signedIn ? "signed in" : "",
    row.id === FAKE_AGENT_ID ? "test agent, on while DESK_AGENT_FAKE is set" : "",
  ];
  return facts.filter((fact) => fact !== "").join(" · ");
}

export function AgentsSection() {
  const [rows, setRows] = useState<AgentRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      setRows(await readRows());
    } catch (err) {
      setError(`Can't reach desk: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function turn(row: AgentRow, change: Change) {
    setError(null);
    try {
      await saveSwitch(row.id, change);
      // Trusting an agent loosens a guard rail, so the badge reads them again.
      if ("trustTools" in change) announceGuardRailsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    // The picker's "Agents" group follows the switch.
    await Promise.all([load(), refreshModels()]);
  }

  if (rows === null) return error ? <section className="settings-section"><h2>Agents</h2><p className="error">{error}</p></section> : null;
  return (
    <section className="settings-section">
      <h2>Agents</h2>
      <p className="notice">A chat on an agent runs on the agent's own program, signed in with your own account, with its own tools and history.</p>
      {error && <p className="error">{error}</p>}
      {rows.map((row) => (
        <SettingRow key={row.id} label={row.name} help={<>{factsOf(row)}<Status row={row} />{row.personalOnly && ` ${PERSONAL_ONLY_TEXT}`}</>}>
          {/* A missing program can't be switched on, but one already on can be switched off. */}
          {row.id !== FAKE_AGENT_ID && <input type="checkbox" checked={row.on} disabled={!row.found && !row.on} onChange={(e) => void turn(row, { on: e.target.checked })} />}
        </SettingRow>
      ))}
      {rows.filter((row) => row.on && row.id !== FAKE_AGENT_ID).map((row) => (
        <Fragment key={`${row.id}:switches`}>
          <SettingRow label={`${row.name} runs its tools without asking`} help={TRUST_TEXT}>
            <input type="checkbox" checked={row.trustTools} aria-label={`${row.name} runs its tools without asking`} onChange={(e) => void turn(row, { trustTools: e.target.checked })} />
          </SettingRow>
          <SettingRow label={`Give ${row.name} desk's chat tools`} help={DESK_TOOLS_TEXT}>
            <input type="checkbox" checked={row.deskTools} aria-label={`Give ${row.name} desk's chat tools`} onChange={(e) => void turn(row, { deskTools: e.target.checked })} />
          </SettingRow>
        </Fragment>
      ))}
    </section>
  );
}
