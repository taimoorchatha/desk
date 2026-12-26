// "Update available: vX", small and muted, while the daily check knows of a
// newer release. Its popover shows the command; the page downloads nothing.
import { useEffect, useState } from "react";
import { deskFetch } from "../../api.ts";
import "./updates.css";

// The server asks GitHub at most once a day whatever this is; asking the server
// every hour only lets a desk left open for days see a new release.
export const ASK_EVERY_MS = 60 * 60 * 1000;

export function UpdateAvailable() {
  const [version, setVersion] = useState<string | null>(null);
  const [homebrew, setHomebrew] = useState(false);

  useEffect(() => {
    async function ask() {
      const res = await deskFetch("/api/update").catch(() => null);
      if (!res?.ok) return;
      const body = (await res.json()) as { available?: unknown; homebrew?: unknown };
      setHomebrew(body.homebrew === true);
      setVersion(typeof body.available === "string" ? body.available : null);
    }
    void ask();
    const timer = setInterval(ask, ASK_EVERY_MS);
    return () => clearInterval(timer);
  }, []);

  if (version === null) return null;
  if (homebrew) {
    return (
      <details className="update-available">
        <summary>Update available: v{version}</summary>
        <p>
          desk was installed with Homebrew. Run <code>brew upgrade desk</code> in a terminal.
        </p>
      </details>
    );
  }
  return (
    <details className="update-available">
      <summary>Update available: v{version}</summary>
      <p>
        Run <code>desk update</code> in a terminal. It checks the download, keeps this version as <code>desk.previous</code>, and restarts desk;{" "}
        <code>desk update --rollback</code> puts it back.
      </p>
    </details>
  );
}
