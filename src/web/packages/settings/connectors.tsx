// "Connectors" in Settings (docs/spec/connectors.md, decision 10): one row per
// MCP server, Notion first. A row is one line: the name, its workspace, how
// many tools are on, and Connect or Disconnect. The rest sits behind ⋯. No
// answer holds a token; the page only shows what the server says about each.
import { useEffect, useState } from "react";
import type { ConnectorStatus } from "../../../connectors/index.ts";
import { deskFetch } from "../../api.ts";
import { AddServer } from "./connectors-add.tsx";
import { sendConnector, ToolsPanel } from "./connectors-tools.tsx";
import "./connectors.css";

async function readServers(): Promise<ConnectorStatus[]> {
  const res = await deskFetch("/api/connectors");
  if (!res.ok) throw new Error(await res.text());
  const answer = await res.json();
  return Array.isArray(answer?.servers) ? answer.servers : [];
}

// Connect and Disconnect come from the sign-in package; a desk without it answers 404.
async function signIn(id: string, step: "connect" | "disconnect"): Promise<{ url?: string; message?: string | null }> {
  const res = await deskFetch(`/api/connectors/${id}/${step}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (res.status === 404) throw new Error("Signing in isn't available in this desk yet.");
  if (!res.ok) throw new Error((await res.text()) || "desk refused that without saying why.");
  return res.json().catch(() => ({}));
}

// The page goes to the server's sign-in in the same tab; it comes back to Settings.
async function connect(id: string): Promise<void> {
  const { url } = await signIn(id, "connect");
  if (typeof url === "string" && url.startsWith("http")) location.href = url;
}

// Removed here is done even when the server doesn't confirm its end, and the owner is told.
async function remove(id: string): Promise<void> {
  const { message } = await sendConnector(`/api/connectors/${id}`, undefined, "DELETE");
  if (message) throw new Error(message);
}

function toolsText(server: ConnectorStatus): string | null {
  if (!server.connected) return null;
  const { on, total } = server.tools;
  if (on === total) return `${total} ${total === 1 ? "tool" : "tools"}`;
  return `${on} of ${total} tools`;
}

// A changed tool is held out of new chats, so the row says so; it never waits for Tools to be opened.
function changedText(server: ConnectorStatus): string | null {
  if (!server.connected || server.tools.changed === 0) return null;
  return `${server.tools.changed} changed`;
}

function stateParts(server: ConnectorStatus): string[] {
  const parts: (string | null)[] = [server.workspace, server.kind === "local" ? "local" : null, toolsText(server), changedText(server)];
  if (server.kind === "local" && server.on) parts.push(server.running ? "running" : "not running");
  if (!server.on) parts.push("off");
  else if (server.kind === "remote" && !server.connected && !server.error) parts.push("Not connected");
  return parts.filter((part): part is string => part !== null);
}

type RowProps = {
  server: ConnectorStatus;
  busy: boolean;
  run: (work: () => Promise<unknown>) => Promise<void>;
  reload: () => void;
  // Counts the row actions so far; an open Tools panel reads again when it grows.
  actions: number;
};

function ConnectorRow({ server, busy, run, reload, actions }: RowProps) {
  const [menu, setMenu] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const base = `/api/connectors/${server.id}`;
  const isRemote = server.kind === "remote";

  return (
    <li className="connector">
      <div className="connector-line">
        <strong>{server.name}</strong>
        <span className="notice">{stateParts(server).map((part) => ` · ${part}`)}</span>
        {isRemote && server.on && !server.connected && <button type="button" disabled={busy} onClick={() => void run(() => connect(server.id))}>Connect</button>}
        {isRemote && server.connected && <button type="button" disabled={busy} onClick={() => void run(() => signIn(server.id, "disconnect"))}>Disconnect</button>}
        <button type="button" className="more" aria-label={`More for ${server.name}`} aria-expanded={menu} onClick={() => setMenu(!menu)}>⋯</button>
      </div>
      {server.error && <div className="error">{server.error}</div>}
      {menu && (
        <div className="connector-actions">
          <button type="button" className="link" onClick={() => setShowTools(!showTools)}>Tools</button>
          <button type="button" className="link" disabled={busy} onClick={() => void run(() => sendConnector(`${base}/refresh`))}>Refresh tools</button>
          <button type="button" className="link" disabled={busy} onClick={() => void run(() => sendConnector(`${base}/on`, { on: !server.on }))}>{server.on ? "Turn off" : "Turn on"}</button>
          {!confirmRemove && <button type="button" className="link" onClick={() => setConfirmRemove(true)}>Remove</button>}
          {confirmRemove && (
            <span>
              Remove {server.name} and its sign-in?{" "}
              <button type="button" className="link" disabled={busy} onClick={() => void run(() => remove(server.id))}>Remove</button>{" "}
              <button type="button" className="link" onClick={() => setConfirmRemove(false)}>Keep</button>
            </span>
          )}
        </div>
      )}
      {showTools && <ToolsPanel id={server.id} onChange={reload} readAgainWhen={actions} />}
    </li>
  );
}

export function ConnectorsSection() {
  const [servers, setServers] = useState<ConnectorStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actions, setActions] = useState(0);

  async function load() {
    try {
      setServers(await readServers());
    } catch (err) {
      setError(`Can't reach desk: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  useEffect(() => {
    void load();
  }, []);

  // Runs one change, then reads the list again; a refusal shows the server's words.
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    await load();
    setActions((count) => count + 1);
    setBusy(false);
  }

  async function connectNotion() {
    await sendConnector("/api/connectors", { preset: "notion" });
    await connect("notion");
  }

  if (servers === null) return error ? <section className="settings-section"><h2>Connectors</h2><p className="error">{error}</p></section> : null;
  const hasNotion = servers.some((server) => server.id === "notion");
  return (
    <section className="settings-section">
      <h2>Connectors</h2>
      <p className="notice">Servers that give a chat more tools, such as Notion. Every tool they add asks before it runs, until you set a rule.</p>
      {error && <p className="error">{error}</p>}
      <ul className="connectors">
        {servers.map((server) => <ConnectorRow key={server.id} server={server} busy={busy} run={run} reload={() => void load()} actions={actions} />)}
      </ul>
      <div className="connector-buttons">
        {!hasNotion && <button type="button" disabled={busy} onClick={() => void run(connectNotion)}>Connect Notion</button>}
        <AddServer onAdded={() => void load()} />
      </div>
    </section>
  );
}
