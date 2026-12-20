// "Add a server" in Settings, Connectors (docs/spec/connectors.md, decision
// 10): a remote server's URL, with a token if it has one, or a local server's
// command. A secret goes to credentials.json; settings.json keeps only its name.
import { useState, type FormEvent } from "react";
import { sendConnector } from "./connectors-tools.tsx";

type Secret = { name: string; value: string };

// Up to 20 characters of a-z, 0-9 and single hyphens, the server's own rule.
function suggestedId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20).replace(/-$/, "");
}

// NAME=value per line; a line without "=" is left out.
function envOf(lines: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of lines.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  return env;
}

// The form is its own component so its fields are thrown away when it closes.
// Kept, the last server's token would ride along with the next one added.
export function AddServer({ onAdded }: { onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  if (!open) return <button type="button" onClick={() => setOpen(true)}>Add a server</button>;
  return <AddServerForm onAdded={onAdded} close={() => setOpen(false)} />;
}

function AddServerForm({ onAdded, close }: { onAdded: () => void; close: () => void }) {
  const [kind, setKind] = useState<"remote" | "local">("remote");
  const [name, setName] = useState("");
  const [id, setId] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [command, setCommand] = useState("");
  const [env, setEnv] = useState("");
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function body() {
    const common = { id: id ?? suggestedId(name), name };
    if (kind === "remote") return { kind, ...common, url, bearer: token || undefined };
    const secretEnv = Object.fromEntries(secrets.filter((secret) => secret.name !== "").map((secret) => [secret.name, secret.value]));
    return { kind, ...common, command: command.trim().split(/\s+/), env: envOf(env), secretEnv };
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await sendConnector("/api/connectors", body());
      onAdded();
      close();
      return;
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
    setBusy(false);
  }

  const setSecret = (at: number, change: Partial<Secret>) => setSecrets(secrets.map((secret, i) => (i === at ? { ...secret, ...change } : secret)));
  return (
    <form className="connector-add" onSubmit={(e) => void submit(e)}>
      <label>
        Kind
        <select value={kind} onChange={(e) => setKind(e.target.value as "remote" | "local")}>
          <option value="remote">A remote server's URL</option>
          <option value="local">A local server's command</option>
        </select>
      </label>
      <label>Name <input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Id <input value={id ?? suggestedId(name)} onChange={(e) => setId(e.target.value)} required /></label>
      {kind === "remote" ? (
        <>
          <label>URL <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} required /></label>
          <label>Token, if it takes one <input type="password" autoComplete="new-password" value={token} onChange={(e) => setToken(e.target.value)} /></label>
        </>
      ) : (
        <>
          <label>Command <input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="/path/to/server --flag" required /></label>
          <label>Environment, NAME=value per line <textarea value={env} onChange={(e) => setEnv(e.target.value)} rows={2} /></label>
          {secrets.map((secret, at) => (
            <div key={at} className="connector-secret">
              <input aria-label="Secret name" placeholder="NAME" value={secret.name} onChange={(e) => setSecret(at, { name: e.target.value })} />
              <input aria-label="Secret value" type="password" autoComplete="new-password" value={secret.value} onChange={(e) => setSecret(at, { value: e.target.value })} />
            </div>
          ))}
          <button type="button" className="link" onClick={() => setSecrets([...secrets, { name: "", value: "" }])}>Add a secret</button>
        </>
      )}
      {error && <p className="error">{error}</p>}
      <div className="connector-add-actions">
        <button type="submit" disabled={busy}>Add</button>
        <button type="button" onClick={close}>Cancel</button>
      </div>
    </form>
  );
}
