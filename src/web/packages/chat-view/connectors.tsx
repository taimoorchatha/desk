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

// What the server says a call in this chat gets. The chat's own toggles aren't
// enough: a fork takes its parent's state as of when it was made, and a child
// a model started is held off by any chat above it that has the connector off.
type Switch = { id: string; off: boolean; heldAbove: boolean };

async function switchesOf(thread: string): Promise<Switch[] | null> {
  const res = await deskFetch(`/api/threads/${thread}/connectors`).catch(() => null);
  if (res === null || !res.ok) return null;
  const answer = await res.json().catch(() => null);
  return Array.isArray(answer?.connectors) ? answer.connectors : null;
}

export function ConnectorsMenu({ thread, events, running }: { thread: string; events: StoredEvent[]; running: boolean }) {
  const [open, setOpen] = useState(false);
  const [connected, setConnected] = useState<ConnectorStatus[]>([]);
  const [switches, setSwitches] = useState<Switch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const created = events.find((event) => event.type === "thread.created");
  const pinned: PinnedConnector[] = (created?.data as EventData["thread.created"] | undefined)?.connectors ?? [];
  const hasCreated = created !== undefined;
  useEffect(() => {
    if (hasCreated) void connectedNow().then(setConnected);
  }, [thread, hasCreated]);

  // Read when the menu opens and after each switch in this chat's own events.
  // A chat above can change the answer without an event here, so a menu left
  // open can be a step behind until it is closed and opened again.
  const toggleCount = useMemo(() => (pinned.length > 0 ? events.filter((event) => event.type === "connector.toggled").length : 0), [events, pinned.length]);
  useEffect(() => {
    if (!open || pinned.length === 0) return;
    let stale = false;
    void switchesOf(thread).then((answer) => {
      if (!stale) setSwitches(answer);
    });
    return () => {
      stale = true;
    };
  }, [thread, open, toggleCount, pinned.length]);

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
          {pinned.map((connector) => {
            const state = switches?.find((each) => each.id === connector.id);
            const heldAbove = state?.heldAbove === true;
            return (
              <label key={connector.id}>
                <input type="checkbox" checked={state !== undefined && !state.off} disabled={running || state === undefined || heldAbove} onChange={(e) => void turn(connector.id, e.target.checked)} /> {connector.name}
                {heldAbove && <span className="notice"> · Off in the chat above</span>}
              </label>
            );
          })}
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
