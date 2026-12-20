// Settings → Browser for agents (docs/spec/browser.md, "How desk installs it"):
// the page states the download and the disk space before the owner presses
// Install, since desk never downloads Chromium on its own. It shows the local
// ports the browser may reach as permissions.json has them; only the file
// opens one.
import { useEffect, useState } from "react";
import { deskFetch, postJson } from "../../api.ts";
import { useLive, useStore } from "../../store.ts";

type BrowserState = {
  installed: boolean;
  version: string | null;
  platform: string | null;
  downloadBytes: number | null;
  diskBytes: number;
  installing: boolean;
  error: string | null;
};
type Rail = { id: string; detail: string; howToChange: string };

// The live.status name src/http/browser.ts sends install progress under. Not
// imported: that file is the server's, and this one runs in the page.
const INSTALL_STATUS = "desk-browser-install";
const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

async function readJson(path: string): Promise<any> {
  const res = await deskFetch(path).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export function BrowserSettings() {
  const live = useLive(useStore(), INSTALL_STATUS);
  const progress = live?.status;
  const [state, setState] = useState<BrowserState | null>(null);
  const [ports, setPorts] = useState<Rail | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Never clears the error: Install and Remove read again after they fail,
  // and their refusal must stay on screen.
  async function reload() {
    try {
      setState(await readJson("/api/browser"));
      const { rails } = await readJson("/api/guard-rails");
      setPorts(rails.find((rail: Rail) => rail.id === "browser-ports") ?? null);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  // Read again when the install ends, which its last status line says. Each
  // line is a new object, so two installs that end alike both read again.
  const ended = progress !== undefined && !progress.startsWith("Downloading") ? live : null;
  useEffect(() => {
    setError(null);
    void reload();
  }, [ended]);

  async function install() {
    setError(null);
    await postJson("/api/browser/install", {}).catch((err) => setError(String(err)));
    await reload();
  }

  // Every open browser closes with it.
  async function remove() {
    setError(null);
    const res = await deskFetch("/api/browser", { method: "DELETE", headers: { "content-type": "application/json" } }).catch(() => null);
    if (res === null) setError("Can't reach desk. Is it running?");
    else if (!res.ok) setError(await res.text());
    await reload();
  }

  const isInstalling = state?.installing === true;
  return (
    <section className="settings-section browser-settings">
      <h2>Browser for agents</h2>
      <p className="notice">
        A headless Chromium that chats drive to open pages, read them and take screenshots. It runs inside desk's sandbox and follows
        each chat's network switch. Chats made after the install get the browser tools; older chats keep the tools they started with.
      </p>
      {state && !state.installed && !isInstalling && (
        <p>
          Not installed. The download is {state.downloadBytes === null ? "not available for this platform" : megabytes(state.downloadBytes)}, and it takes
          about {megabytes(state.diskBytes)} on disk.
        </p>
      )}
      {state?.installed && <p>Installed: {state.version}</p>}
      {isInstalling && <p>{progress?.startsWith("Downloading") ? progress : "Starting the download…"}</p>}
      {state?.error && <p className="error">The last install failed: {state.error}</p>}
      {state && !state.installed && state.downloadBytes !== null && (
        <button disabled={isInstalling} onClick={() => void install()}>
          Install
        </button>
      )}
      {state?.installed && <button onClick={() => void remove()}>Remove</button>}
      {ports && (
        <p className="notice">
          Local ports: {ports.detail} {ports.howToChange}
        </p>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
