// The connect screen, a page at #connect: paste an Anthropic API key, sign in
// with `ant auth login`, or carry on with the canned fake model. The key goes
// to the server once and is never shown again; leaving the page makes the app
// read the status afresh. While desk runs on the fake model, a banner says so.
import { useEffect, useState, type FormEvent } from "react";
import { deskFetch } from "../api.ts";
import { refreshModels } from "../models.ts";
import { definePackage, type StatusItemProps } from "../slots.tsx";
import type { Store } from "../store.ts";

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
  const res = await deskFetch(path, init);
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

// Whether each desk page opened on its bare URL and hasn't been sent here yet.
// It is read at the first render, because a shell may put a saved chat in the
// URL before the status arrives, and kept per store rather than in a ref,
// because the banner remounts whenever a page opens or closes.
const openedPlain = new WeakMap<Store, boolean>();

// Opening desk with no working model shows the connect page first; a link
// straight to a thread or page goes there instead.
function useConnectOnStart(store: Store, status: StatusItemProps["status"]) {
  if (!openedPlain.has(store)) openedPlain.set(store, location.hash === "");
  useEffect(() => {
    if (status === null || !openedPlain.get(store)) return;
    openedPlain.set(store, false);
    if (status.llm === "fake") location.hash = "#connect";
  }, [store, status]);
}

function FakeModelBanner({ store, status, page }: StatusItemProps) {
  useConnectOnStart(store, status);
  if (status?.llm !== "fake" || page) return null;
  return (
    <div className="banner">
      Fake model: replies are canned. <a href="#connect">Connect a model</a> to talk to Claude.
    </div>
  );
}

export const connect = definePackage({
  id: "connect",
  slots: { page: { path: "connect", render: ConnectScreen }, status: { render: FakeModelBanner } },
});
