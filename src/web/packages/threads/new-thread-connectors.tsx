// "Connectors" in the New thread panel (docs/spec/connectors.md, decision 6):
// each connector that is on and connected, ticked. A chat gets the ticked ones'
// tools for good, so this is the only place to leave one out before it starts.
// Nothing shows with no connector connected.
import { useEffect, useState } from "react";
import type { ConnectorStatus } from "../../../connectors/index.ts";
import { deskFetch } from "../../api.ts";

async function connectedNow(): Promise<ConnectorStatus[]> {
  const res = await deskFetch("/api/connectors").catch(() => null);
  if (res === null || !res.ok) return [];
  const answer = await res.json().catch(() => null);
  const servers: ConnectorStatus[] = Array.isArray(answer?.servers) ? answer.servers : [];
  return servers.filter((server) => server.on && server.connected);
}

// `onChange` gets the ticked ids, or undefined while all are ticked, which the server reads as "every one that is on".
export function NewThreadConnectors({ onChange }: { onChange: (chosen: string[] | undefined) => void }) {
  const [servers, setServers] = useState<ConnectorStatus[]>([]);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  useEffect(() => {
    void connectedNow().then(setServers);
  }, []);
  if (servers.length === 0) return null;

  function flip(id: string) {
    const next = new Set(unticked);
    if (!next.delete(id)) next.add(id);
    setUnticked(next);
    onChange(next.size === 0 ? undefined : servers.map((server) => server.id).filter((each) => !next.has(each)));
  }

  return (
    <fieldset className="nt-connectors">
      <legend>Connectors</legend>
      {servers.map((server) => (
        <label key={server.id}>
          <input type="checkbox" checked={!unticked.has(server.id)} onChange={() => flip(server.id)} /> {server.name}
        </label>
      ))}
    </fieldset>
  );
}
