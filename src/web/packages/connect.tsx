// The connect screen, a page at #connect: paste an Anthropic API key, sign in
// with `ant auth login`, or carry on with the canned fake model. The key goes
// to the server once and is never shown again; leaving the page makes the app
// read the status afresh.
import { useState, type FormEvent } from "react";
import { refreshModels } from "../models.ts";
import { definePackage } from "../slots.tsx";

const CREDITS_URL = "https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers";

// A refused key comes back as {error}; a malformed body as plain text.
async function refusal(res: Response): Promise<string> {
  const text = await res.text();
  try {
    return JSON.parse(text).error ?? text;
  } catch {
    return text;
  }
}

// Posts to a credentials route. Returns why desk still has no model, or null
// once it has one, and then the pickers' model list is fetched again.
export async function tryConnect(path: string, body: unknown): Promise<string | null> {
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(path, init);
  if (!res.ok) return refusal(res);
  const status = await res.json();
  if (status.llm === "fake") return `Still no working credentials. Did \`ant auth login\` finish? (${status.reason})`;
  await refreshModels();
  return null;
}

export function ConnectScreen() {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(path: string, body: unknown) {
    setBusy(true);
    setError(null);
    const problem = await tryConnect(path, body).catch((err) => String(err));
    setBusy(false);
    if (problem) return setError(problem);
    setApiKey("");
    location.hash = "";
  }

  function connectKey(e: FormEvent) {
    e.preventDefault();
    void post("/api/credentials", { provider: "anthropic", apiKey });
  }

  return (
    <div className="connect">
      <h1>Connect a model</h1>
      <form onSubmit={connectKey}>
        <label>
          Paste an Anthropic API key
          <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoFocus />
        </label>
        <button type="submit" disabled={busy || apiKey.trim() === ""}>Connect</button>
      </form>
      {error && <p className="error">{error}</p>}
      <p>
        Or sign in by running <code>ant auth login</code> in a terminal, then{" "}
        <button disabled={busy} onClick={() => void post("/api/credentials/check", {})}>Check again</button>
      </p>
      <p>
        Or <a href="#">try the fake model</a>: its replies are canned.
      </p>
      <p className="notice">
        Claude Max, Ultra and Team plans include monthly API credits.{" "}
        <a href={CREDITS_URL} target="_blank" rel="noreferrer">How to claim them</a>
      </p>
    </div>
  );
}

export const connect = definePackage({
  id: "connect",
  slots: { page: { path: "connect", render: ConnectScreen } },
});
