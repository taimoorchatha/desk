// Settings, Terminal (docs/spec/terminal.md, decisions 7 and 11). The switch
// is a guard rail: it is written through desk's guard-rails route, which keeps
// the old permissions.json as a version. Option as Meta is a preference, so it
// goes to settings.json.
import { useEffect, useState } from "react";
import { announceGuardRailsChanged, deskFetch } from "../../api.ts";
import { IS_MAC } from "../../keys.ts";
import { refreshTerminals, runningTerminals } from "./status.tsx";
import "./opening.css";

type Switches = { on: boolean; inDevMode: boolean };
// null: desk can't read the section of permissions.json, so the rail's own row says why.
type Loaded = { switches: Switches | null } | null;

const WARNING =
  "Runs your login shell outside desk's sandbox, as you, with your files, keys and network. Only your signed-in browser can type in it; no model, tool or chat can. Whatever you run there, Claude Code included, can do anything you can.";
const JSON_HEADERS = { "content-type": "application/json" };

async function said(res: Response | null): Promise<string> {
  return res ? res.text() : "Can't reach desk. Is it running?";
}

export function TerminalSection({ isMac = IS_MAC }: { isMac?: boolean }) {
  const [loaded, setLoaded] = useState<Loaded>(null);
  const [error, setError] = useState<string | null>(null);
  // How many running terminals switching off would end; null when not asking.
  const [asking, setAsking] = useState<number | null>(null);

  useEffect(() => {
    void deskFetch("/api/guard-rails")
      .then((res) => {
        if (!res.ok) throw new Error("desk answered with an error");
        return res.json();
      })
      .then((answer) => setLoaded({ switches: answer.terminal ?? null }))
      .catch(() => setError("Can't read the terminal's switch."));
  }, []);

  async function save(changes: Partial<Switches>): Promise<void> {
    const res = await deskFetch("/api/guard-rails/terminal", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(changes) }).catch(() => null);
    if (!res?.ok) return setError(await said(res));
    setLoaded({ switches: (await res.json()).terminal ?? null });
    setError(null);
    announceGuardRailsChanged();
  }

  // Ending the programs is the switch's own doing (desk ends every terminal
  // within a second of the file changing); the owner is asked first.
  async function turnOff(): Promise<void> {
    await refreshTerminals();
    const running = runningTerminals().length;
    if (running > 0) return setAsking(running);
    await save({ on: false });
  }

  async function answerEnd(isYes: boolean): Promise<void> {
    setAsking(null);
    if (isYes) await save({ on: false });
  }

  if (!loaded) {
    if (!error) return null;
    return (
      <section className="settings-section terminal-settings">
        <h2>Terminal</h2>
        <p className="error">{error}</p>
      </section>
    );
  }
  const { switches } = loaded;
  if (!switches) {
    return (
      <section className="settings-section terminal-settings">
        <h2>Terminal</h2>
        <p className="notice">desk can't read the terminal's switch in permissions.json, so the terminal stays off. Guard rails says why.</p>
      </section>
    );
  }
  return (
    <section className="settings-section terminal-settings">
      <h2>Terminal</h2>
      <label>
        <input type="checkbox" checked={switches.on} onChange={(event) => void (event.target.checked ? save({ on: true }) : turnOff())} /> Let me open terminals
      </label>
      <p className="notice">{WARNING}</p>
      {asking !== null && (
        <p role="alert">
          End {asking} running {asking === 1 ? "terminal" : "terminals"}?{" "}
          <button className="terminal-action" onClick={() => void answerEnd(true)}>
            Yes
          </button>{" "}
          ·{" "}
          <button className="terminal-action" onClick={() => void answerEnd(false)}>
            No
          </button>
        </p>
      )}
      {switches.on && (
        <>
          <label>
            <input type="checkbox" checked={switches.inDevMode} onChange={(event) => void save({ inDevMode: event.target.checked })} /> Also while desk runs in dev mode
          </label>
          <p className="notice">On, a chat's edit under src/web/ is one reload from a shell outside the sandbox. Off, terminals stay closed in dev mode.</p>
        </>
      )}
      {isMac && <OptionAsMeta />}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

// On unless the owner turns it off, to type accented characters. Each terminal reads it as it opens.
function OptionAsMeta() {
  const [file, setFile] = useState<{ terminal?: { macOptionIsMeta?: boolean } } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function send(init?: RequestInit): Promise<void> {
    const res = await deskFetch("/api/settings", init).catch(() => null);
    if (!res?.ok) return setError(await said(res));
    setFile((await res.json()).file ?? {});
    setError(null);
  }
  useEffect(() => {
    void send();
  }, []);

  // Only this key is sent; the server keeps every other top-level key as it is.
  function choose(isMeta: boolean): void {
    const settings = { terminal: { ...file?.terminal, macOptionIsMeta: isMeta } };
    void send({ method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ settings }) });
  }

  if (!file) return error ? <p className="error">{error}</p> : null;
  return (
    <>
      <label>
        <input type="checkbox" checked={file.terminal?.macOptionIsMeta !== false} onChange={(event) => choose(event.target.checked)} /> Option works as Meta
      </label>
      <p className="notice">On: Option+Enter and Option+P reach Claude Code. Off: Option types accented characters instead.</p>
      {error && <p className="error">{error}</p>}
    </>
  );
}
