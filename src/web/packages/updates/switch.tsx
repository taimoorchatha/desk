// "Check for updates once a day" in Settings: on unless the owner turns it
// off, saved as updates.check alone (docs/spec/update.md).
import { useEffect, useState } from "react";
import { deskFetch } from "../../api.ts";
import { SettingRow } from "../settings/row.tsx";

type SettingsFile = { updates?: { check?: boolean } };

export function UpdateCheckSwitch() {
  const [file, setFile] = useState<SettingsFile | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function send(init?: RequestInit) {
    const res = await deskFetch("/api/settings", init).catch(() => null);
    if (!res?.ok) {
      setError(res ? await res.text() : "Can't reach desk.");
      return;
    }
    setFile((await res.json()).file ?? {});
    setError(null);
  }
  useEffect(() => {
    void send();
  }, []);

  // Only this key is sent; the server keeps every other top-level key as it is.
  function choose(on: boolean) {
    const settings = { updates: { ...file?.updates, check: on } };
    void send({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings }) });
  }

  if (file === null) return null;
  return (
    <section className="settings-section">
      <h2>Updates</h2>
      <SettingRow
        label="Check for updates once a day"
        help={<>desk asks GitHub for the newest release's version number, and shows "Update available" if there is a newer one. It downloads nothing; <code>desk update</code> in a terminal installs it.</>}
      >
        <input type="checkbox" checked={file.updates?.check !== false} onChange={(event) => choose(event.target.checked)} />
      </SettingRow>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
