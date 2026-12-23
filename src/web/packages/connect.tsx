// The connect screen, a page at #connect: paste an Anthropic API key, sign in
// with `ant auth login`, or carry on with the canned fake model. The key goes
// to the server once and is never shown again; leaving the page makes the app
// read the status afresh. While desk has no Claude credentials, a banner says so,
// and another says when the live connection to desk has been lost for 1 s.
import { useEffect, useState, type FormEvent } from "react";
import { postJson } from "../api.ts";
import { hasProviderModel, refreshModels, useModels } from "../models.ts";
import { definePackage, type StatusItemProps } from "../slots.tsx";
import { useSignedOut } from "../socket.ts";
import { useLostAt, useRestart, type Store } from "../store.ts";
import { HideableBanner } from "../warnings.tsx";
import "./connect.css";

// A reconnect that succeeds within this long is not worth a banner.
const LOST_GRACE_MS = 1000;

const CREDITS_URL = "https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers";

// Posts to a credentials route. Returns why desk still has no model, or null
// once it has one, and then the pickers' model list is fetched again.
export async function tryConnect(path: string, body: unknown): Promise<string | null> {
  let status;
  try {
    status = await postJson(path, body);
  } catch (err) {
    return String(err);
  }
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
      <p>
        Or use OpenAI or a model on this machine: <a href="#settings/providers">Model providers</a> in Settings.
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
// straight to a thread or page goes there instead. A working provider other
// than Claude, such as OpenAI or a local server, is a working model: it is
// known only once the model list answers, so the page waits for that.
function useConnectOnStart(store: Store, status: StatusItemProps["status"]) {
  if (!openedPlain.has(store)) openedPlain.set(store, location.hash === "");
  useEffect(() => {
    if (status === null || !openedPlain.get(store)) return;
    openedPlain.set(store, false);
    if (status.llm !== "fake") return;
    void refreshModels().then((list) => {
      const someProviderWorks = list !== null && hasProviderModel(list);
      if (!someProviderWorks) location.hash = "#connect";
    });
  }, [store, status]);
}

export function FakeModelBanner({ store, status, page }: StatusItemProps) {
  useConnectOnStart(store, status);
  const someProviderWorks = hasProviderModel(useModels());
  if (status?.llm !== "fake" || page) return null;
  // Claude chats are answered by the canned model whatever else works, so
  // the note stays; a working provider only changes what it says.
  if (someProviderWorks) {
    return (
      <HideableBanner warning="model-connection" state="claude-canned" mark="Claude isn't connected">
        Claude isn't connected: Claude chats get canned replies. <a href="#connect">Connect a model</a>
      </HideableBanner>
    );
  }
  return (
    <HideableBanner warning="model-connection" state="fake" mark="Fake model">
      Fake model: replies are canned. <a href="#connect">Connect a model</a> to talk to Claude.
    </HideableBanner>
  );
}

// A dev restart already says why desk is away, and a signed-out browser has
// its own page, so neither also reads "Reconnecting". The time lost is the
// store's, so opening a page, which remounts this, doesn't start it over.
export function ReconnectingBanner({ store }: { store: Store }) {
  const lostAt = useLostAt(store);
  const restart = useRestart(store);
  const signedOut = useSignedOut(store);
  const [, rerender] = useState(0);
  useEffect(() => {
    if (lostAt === null) return;
    const timeLeft = lostAt + LOST_GRACE_MS - Date.now();
    if (timeLeft <= 0) return;
    const timer = setTimeout(() => rerender((n) => n + 1), timeLeft);
    return () => clearTimeout(timer);
  }, [lostAt]);
  const stillLost = lostAt !== null && Date.now() - lostAt >= LOST_GRACE_MS;
  const explainedElsewhere = restart !== null || signedOut !== null;
  if (!stillLost || explainedElsewhere) return null;
  return <div className="banner">Reconnecting to desk…</div>;
}

function StatusBanners(props: StatusItemProps) {
  return (
    <>
      <ReconnectingBanner store={props.store} />
      <FakeModelBanner {...props} />
    </>
  );
}

export const connect = definePackage({
  id: "connect",
  slots: { page: { path: "connect", render: ConnectScreen }, status: { render: StatusBanners } },
});
