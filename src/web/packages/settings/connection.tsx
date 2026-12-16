// "Connection" in Settings: which provider desk reaches a model through, and
// where its key came from, as /api/status reports it. Changing it happens on
// the connect page; this section says what is in use, links there, and can
// forget a saved key.
import { useEffect, useState } from "react";
import { deskFetch } from "../../api.ts";
import { refreshModels } from "../../models.ts";

type KeySource = "env" | "file" | "ant-profile";
type Connection = { llm: "anthropic" | "fake"; keySource: KeySource | null };

const KEY_SOURCES: Record<KeySource, string> = {
  env: "ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN, from the environment desk started in",
  file: "the key you pasted, saved in credentials.json",
  "ant-profile": "your `ant auth login` sign-in",
};

export function ConnectionSection() {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await deskFetch("/api/status");
        if (!res.ok) return setError(await res.text());
        setConnection(await res.json());
      } catch (err) {
        setError(`Can't reach desk: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }, []);

  // The server deletes credentials.json and answers with whatever the
  // credential order found without it, so the pickers' models change too.
  async function disconnect() {
    const init = { method: "DELETE", headers: { "content-type": "application/json" } };
    const res = await deskFetch("/api/credentials", init).catch(() => null);
    if (res === null) return setError("Can't reach desk. Is it running?");
    if (!res.ok) return setError(await res.text());
    setError(null);
    setConnection(await res.json());
    await refreshModels();
  }

  const isFake = connection?.llm === "fake";
  const hasSavedKey = connection?.keySource === "file";
  return (
    <section className="settings-section">
      <h2>Connection</h2>
      {error && <p className="error">{error}</p>}
      {isFake && <p>desk runs on the fake model: its replies are canned.</p>}
      {connection && !isFake && (
        <ul>
          <li>Provider: Anthropic</li>
          <li>Key: {connection.keySource ? KEY_SOURCES[connection.keySource] : "none"}</li>
        </ul>
      )}
      {hasSavedKey && (
        <p>
          <button onClick={() => void disconnect()}>Disconnect saved key</button> To undo, paste the key again.
        </p>
      )}
      <a href="#connect">{isFake ? "Connect a model" : "Change the connection"}</a>
    </section>
  );
}
