// Settings → Machines: each machine desk set up over SSH, and Add. The server
// side is FD's src/http/machines.ts; this only calls its routes.
import { useEffect, useState, type FormEvent } from "react";
import { call, isDest, isSignInUrl } from "./request.ts";
import { Setup } from "./setup.tsx";
import "./machines.css";

export type Machine = { id: string; name: string; dest: string; port: number; state: string; version?: string; laptopVersion: string };

export function MachinesSection() {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [setupOf, setSetupOf] = useState<string | null>(null);

  async function load() {
    try {
      const answer = await call("/api/machines");
      setMachines(answer.machines);
    } catch (err) {
      setError((err as Error).message);
    }
  }
  useEffect(() => {
    void load();
  }, []);

  // A setup changes the machines, so the list reloads when one opens or closes.
  function showSetup(id: string | null) {
    setSetupOf(id);
    void load();
  }

  // Keyed by machine, so another machine's setup starts fresh and the last
  // one's pending poll is cleared rather than landing on the new one.
  const setupMachine = machines.find((machine) => machine.id === setupOf);
  return (
    <section className="settings-section machines">
      <h2>Machines</h2>
      {error && <p className="error">{error}</p>}
      {setupOf && <Setup key={setupOf} id={setupOf} machine={setupMachine} onClose={() => showSetup(null)} />}
      {machines.map((machine) => <MachineCard key={machine.id} machine={machine} onSetup={setSetupOf} />)}
      <AddMachine onAdded={showSetup} />
    </section>
  );
}

// A machine that isn't up, or is mid-setup, offers its steps again.
const UP = ["ready", "connecting", "offline"];

function MachineCard({ machine, onSetup }: { machine: Machine; onSetup: (id: string) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(action: "open" | "update" | "remove") {
    setError(null);
    try {
      const answer = await call(`/api/machines/${encodeURIComponent(machine.id)}/${action}`, {});
      if (action === "open") setUrl(isSignInUrl(answer?.url) ? answer.url : null);
      else onSetup(machine.id);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const versionDiffers = machine.version !== undefined && machine.version !== machine.laptopVersion;
  return (
    <div className="machine-card">
      <div>
        <strong>{machine.name}</strong> <code>{machine.dest}</code> <span className="badge">{machine.state.replaceAll("-", " ")}</span>
      </div>
      <div className="notice">
        desk {machine.version ?? "not found"} there, {machine.laptopVersion} here
        {versionDiffers && <span className="badge">update available</span>}
      </div>
      <div className="machine-buttons">
        <button onClick={() => void act("open")}>Open</button>
        <button onClick={() => void act("update")}>Update</button>
        <button onClick={() => void act("remove")}>Remove</button>
        {!UP.includes(machine.state) && (
          <button onClick={() => onSetup(machine.id)}>{machine.state === "host-key-changed" ? "Check the new key" : "Show the steps"}</button>
        )}
      </div>
      {url && (
        <a href={url} target="_blank" rel="noopener noreferrer">
          Open {machine.name} in a new tab
        </a>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function AddMachine({ onAdded }: { onAdded: (id: string) => void }) {
  const [dest, setDest] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!isDest(dest)) {
      setError("Use [user@]host, such as alice@box. A port or a jump host goes in a Host block in ~/.ssh/config.");
      return;
    }
    setError(null);
    try {
      const answer = await call("/api/machines", { dest });
      setDest("");
      onAdded(answer.id);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <form className="machine-add" onSubmit={add}>
      <label>
        Add a machine you reach over SSH <input value={dest} placeholder="alice@box" onChange={(e) => setDest(e.target.value)} />
      </label>
      <button type="submit">Add</button>
      <p className="notice">The name you ssh to. A port or a jump host goes in ~/.ssh/config.</p>
      {error && <p className="error">{error}</p>}
    </form>
  );
}
