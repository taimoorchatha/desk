// The chat's connectors menu (docs/spec/connectors.md, decision 6): a switch
// for each connector this chat started with, and a line for any that is
// connected now but wasn't part of it. A chat's tools never change after it
// starts, so the switch only refuses or allows the calls; the server writes a
// note either way.
import { useEffect, useMemo, useState } from "react";
import type { ConnectorStatus } from "../../../connectors/index.ts";
import type { EventData, PinnedConnector, StoredEvent } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";

// Read each time the chat opens, so a connector connected since shows.
async function connectedNow(): Promise<ConnectorStatus[]> {
  const res = await deskFetch("/api/connectors").catch(() => null);
  if (res === null || !res.ok) return [];
  const answer = await res.json().catch(() => null);
  const servers: ConnectorStatus[] = Array.isArray(answer?.servers) ? answer.servers : [];
  return servers.filter((server) => server.on && server.connected);
}

// The last switch the owner threw for each connector; absent means never.
function switchesIn(events: StoredEvent[]): Map<string, boolean> {
  const on = new Map<string, boolean>();
  for (const event of events) {
    if (event.type !== "connector.toggled") continue;
    const data = event.data as EventData["connector.toggled"];
    on.set(data.id, data.on);
  }
  return on;
}

export function ConnectorsMenu({ thread, events, running }: { thread: string; events: StoredEvent[]; running: boolean }) {
  const [open, setOpen] = useState(false);
  const [connected, setConnected] = useState<ConnectorStatus[]>([]);
  const [error, setError] = useState<string | null>(null);
  const created = events.find((event) => event.type === "thread.created");
  const pinned: PinnedConnector[] = (created?.data as EventData["thread.created"] | undefined)?.connectors ?? [];
  const hasCreated = created !== undefined;
  useEffect(() => {
    if (hasCreated) void connectedNow().then(setConnected);
  }, [thread, hasCreated]);

  // Only a chat that has a connector scans its history for switches.
  const switches = useMemo(() => (pinned.length > 0 ? switchesIn(events) : new Map<string, boolean>()), [events, pinned.length]);
  const pinnedIds = new Set(pinned.map((connector) => connector.id));
  const missing = connected.filter((server) => !pinnedIds.has(server.id));
  if (pinned.length === 0 && missing.length === 0) return null;

  async function turn(id: string, on: boolean) {
    setError(null);
    try {
      await postJson(`/api/threads/${thread}/connectors`, { id, on });
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <div className="chat-connectors">
      <button type="button" aria-label="Connectors in this chat" aria-expanded={open} onClick={() => setOpen(!open)}>⋯</button>
      {open && (
        <div className="menu">
          {pinned.map((connector) => (
            <label key={connector.id}>
              <input type="checkbox" checked={switches.get(connector.id) !== false} disabled={running} onChange={(e) => void turn(connector.id, e.target.checked)} /> {connector.name}
            </label>
          ))}
          {missing.map((server) => (
            <p key={server.id} className="notice">{server.name} wasn't part of this chat when it started. Start a new chat to use it.</p>
          ))}
          {running && <p className="notice">Switches wait for the reply to end.</p>}
          {error && <p className="error">{error}</p>}
        </div>
      )}
    </div>
  );
}
