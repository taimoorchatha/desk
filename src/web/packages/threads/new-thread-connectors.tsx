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

// `chosen` and `onChange` are the panel's own field: the ticked ids, or undefined
// while all are ticked, which the server reads as "every one that is on". The
// ticks live in the panel, so a fresh panel starts with all of them ticked.
type Props = { chosen: string[] | undefined; onChange: (chosen: string[] | undefined) => void };

export function NewThreadConnectors({ chosen, onChange }: Props) {
  const [servers, setServers] = useState<ConnectorStatus[]>([]);
  useEffect(() => {
    void connectedNow().then(setServers);
  }, []);
  if (servers.length === 0) return null;

  const isTicked = (id: string) => chosen === undefined || chosen.includes(id);

  function flip(id: string) {
    const ticked = servers.map((server) => server.id).filter((each) => (each === id ? !isTicked(each) : isTicked(each)));
    onChange(ticked.length === servers.length ? undefined : ticked);
  }

  return (
    <fieldset className="nt-connectors">
      <legend>Connectors</legend>
      {servers.map((server) => (
        <label key={server.id}>
          <input type="checkbox" checked={isTicked(server.id)} onChange={() => flip(server.id)} /> {server.name}
        </label>
      ))}
    </fieldset>
  );
}
