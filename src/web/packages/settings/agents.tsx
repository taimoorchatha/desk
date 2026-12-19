// "Agents" in Settings (docs/spec/acp.md, decision 9): one row per agent
// program desk can run a chat on, with the owner's switch. Nothing is shown
// that desk doesn't know: no version or sign-in state until the route has one.
import { useEffect, useState, type ReactNode } from "react";
import type { AgentRow } from "../../../http/agents.ts";
import { deskFetch } from "../../api.ts";
import { refreshModels } from "../../models.ts";
import "./agents.css";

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

// The server replaces `agents` whole, so the owner's other keys in it (a path,
// the limits) are read and sent back with the one switch.
async function saveSwitch(id: string, on: boolean): Promise<void> {
  const read = await deskFetch("/api/settings");
  if (!read.ok) throw new Error(await read.text());
  const agents = (await read.json()).file?.agents ?? {};
  const settings = { agents: { ...agents, [id]: { ...agents[id], on } } };
  const write = await deskFetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings }) });
  if (!write.ok) throw new Error(await write.text());
}

// The dev fake agent (DESK_AGENT_FAKE) is on for as long as that is set, so a
// switch for it would save a setting that changes nothing.
const FAKE_AGENT_ID = "fake";

function Status({ row }: { row: AgentRow }) {
  if (!row.found) return <p className="notice">Not found. Install it and sign in in a terminal, then reopen Settings.</p>;
  if (row.signedIn === false) return <p className="notice">Not signed in. {SIGN_IN[row.id]}</p>;
  return null;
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

  async function turn(row: AgentRow, on: boolean) {
    setError(null);
    try {
      await saveSwitch(row.id, on);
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
      <ul className="agents">
        {rows.map((row) => (
          <li key={row.id} className="agent">
            <strong>{row.name}</strong>
            {row.personalOnly && <span className="notice"> · personal use only</span>}
            {row.found && row.version && <span> · {row.version}</span>}
            {row.found && row.signedIn && <span> · signed in</span>}
            {row.id === FAKE_AGENT_ID ? (
              <span className="notice"> · test agent, on while DESK_AGENT_FAKE is set</span>
            ) : (
              // A missing program can't be switched on, but one already on can be switched off.
              <label className="switch">
                <input type="checkbox" checked={row.on} disabled={!row.found && !row.on} onChange={(e) => void turn(row, e.target.checked)} /> {row.on ? "On" : "Off"}
              </label>
            )}
            <Status row={row} />
            {row.personalOnly && <p className="notice">{PERSONAL_ONLY_TEXT}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
