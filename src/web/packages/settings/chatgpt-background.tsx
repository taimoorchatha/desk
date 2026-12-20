// "Let ChatGPT chats run in the background" in Settings (docs/spec/chatgpt.md,
// the owner's decisions). Off by default: Sign in with ChatGPT's terms ask
// for the owner's consent before the plan is used without their own message.
// The switch shows once a ChatGPT endpoint is set up; until then the section
// says where to add one.
import { useEffect, useState } from "react";
import { deskFetch } from "../../api.ts";
import { SettingRow } from "./row.tsx";

type SettingsFile = { endpoints?: { kind: string }[]; chatgpt?: { background?: boolean } };

export function ChatGptBackground() {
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
    const settings = { chatgpt: { ...file?.chatgpt, background: on } };
    void send({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings }) });
  }

  const hasChatGpt = file?.endpoints?.some((endpoint) => endpoint.kind === "chatgpt") ?? false;
  const help =
    "Off: a ChatGPT chat uses your plan only to answer your own message. On: also for another chat's message, to resume after desk restarts, and for YOLO's steps.";
  return (
    <section className="settings-section">
      <h2>ChatGPT</h2>
      {file && !hasChatGpt && (
        <p className="notice">
          Add ChatGPT under <a href="#settings/providers">Model providers</a> to choose this.
        </p>
      )}
      {hasChatGpt && (
        <SettingRow label="Let ChatGPT chats run in the background" help={help}>
          <input type="checkbox" checked={file?.chatgpt?.background === true} onChange={(event) => choose(event.target.checked)} />
        </SettingRow>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
