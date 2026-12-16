// "Browsers signed in" in Settings: every session of this desk, with a Sign
// out for each and one for all of them (docs/spec/signin.md, Settings → Browsers).
import { useEffect, useState } from "react";
import { deskFetch, postJson } from "../../api.ts";
import { signingOutHere } from "../../socket.ts";
import { useStore } from "../../store.ts";

type Session = { id: string; browser: string; method: "window" | "link"; createdAt: string; expiresAt: string; current: boolean };

const METHODS = { window: "signed in with the desk window", link: "signed in with a link" };

// "3 Dec", as the spec shows it, whatever the browser's language.
function day(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

export function BrowsersSection() {
  const store = useStore();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  async function load() {
    try {
      const res = await deskFetch("/api/sessions");
      if (!res.ok) return setError(await res.text());
      setSessions(await res.json());
    } catch (err) {
      setError(`Can't reach desk: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  // Ending this page's own session closes its live socket with 4401, which
  // shows the signed-out page; there is nothing left to load here.
  async function signOut(path: string, body: object, endsThisPage: boolean) {
    setError(null);
    signingOutHere(store, endsThisPage);
    try {
      await postJson(path, body);
    } catch (err) {
      signingOutHere(store, false);
      return setError(String(err));
    }
    setAsking(false);
    if (!endsThisPage) await load();
  }

  function signOutOne(session: Session) {
    if (session.current) return signOut("/api/sign-out", {}, true);
    return signOut("/api/sessions/revoke", { id: session.id }, false);
  }

  return (
    <section className="settings-section">
      <h2>Browsers signed in</h2>
      {error && <p className="error">{error}</p>}
      <ul>
        {sessions.map((session) => (
          <li key={session.id}>
            {session.browser || "A browser"}
            {session.current && " · this browser"} · {METHODS[session.method]}, {day(session.createdAt)} · ends {day(session.expiresAt)}{" "}
            <button onClick={() => void signOutOne(session)}>Sign out</button>
          </li>
        ))}
      </ul>
      {!asking && <button onClick={() => setAsking(true)}>Sign out everywhere</button>}
      {asking && (
        <div className="confirm">
          Sign out every browser signed in to this desk, this one included?
          <div className="confirm-actions">
            <button onClick={() => void signOut("/api/sessions/revoke", { all: true }, true)}>Sign out everywhere</button>
            <button onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </div>
      )}
      <p className="notice">
        Each sign-in lasts 30 days. <code>desk link --revoke-all</code> does the same as Sign out everywhere, from a terminal. Replies already
        running keep going; stop them from their threads.
      </p>
    </section>
  );
}
