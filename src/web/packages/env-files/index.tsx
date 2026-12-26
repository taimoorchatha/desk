// The owner's readEnvFiles switch in view: a Settings section that turns it
// on or off for each workspace, and a mark on every chat of a workspace while
// it is on, so a loosened guard rail is never out of sight. The server side
// is src/http/env-files.ts; only the owner's click here or a hand edit of
// permissions.json changes it.
import { useState, useSyncExternalStore } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { announceGuardRailsChanged, deskFetch } from "../../api.ts";
import { type ChatHeaderProps, definePackage, type ThreadMarkProps } from "../../slots.tsx";
import { useStore, useThreads, useWorkspace } from "../../store.ts";
import { SettingRow } from "../settings/row.tsx";
import "./env-files.css";

type Switches = Record<string, boolean>;

// One copy for every mark and the Settings section, fetched once per page load.
let switches: Switches = {};
let requested = false;
const listeners = new Set<() => void>();

// Resolves to an error message when the server refuses, else null.
export async function reloadEnvSwitches(): Promise<string | null> {
  requested = true;
  const res = await deskFetch("/api/settings/env-files").catch((err) => new Response(String(err), { status: 599 }));
  if (!res.ok) return await res.text();
  switches = await res.json();
  for (const listener of listeners) listener();
  return null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!requested) void reloadEnvSwitches();
  return () => listeners.delete(listener);
}

function useSwitches(): Switches {
  return useSyncExternalStore(subscribe, () => switches, () => switches);
}

function workspaceOf(events: StoredEvent[] | undefined): string | undefined {
  const created = events?.find((event) => event.type === "thread.created");
  return (created?.data as EventData["thread.created"] | undefined)?.workspace;
}

// The folder the chat works in now: a move takes it out of a workspace whose
// .env files it could read, or into one.
function useIsOn(thread: string): boolean {
  const workspace = useWorkspace(useStore(), thread);
  return useSwitches()[workspace ?? ""] === true;
}

export function EnvFilesMark({ thread }: ThreadMarkProps) {
  if (!useIsOn(thread)) return null;
  return <span className="env-mark" title="You let this workspace's chats read its .env, key and credentials files. Turn it off in Settings.">reads .env</span>;
}

export function EnvFilesBanner({ thread }: ChatHeaderProps) {
  if (!useIsOn(thread)) return null;
  return <div className="banner">This chat can read its workspace's .env, key and credentials files: you turned that on in <a href="#settings/env-files">Settings</a>.</div>;
}

export function EnvFilesSetting() {
  const store = useStore();
  const threads = useThreads(store);
  const current = useSwitches();
  const [error, setError] = useState<string | null>(null);

  async function save(workspace: string, on: boolean) {
    const init = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace, on }) };
    const res = await deskFetch("/api/settings/env-files", init);
    setError(res.ok ? await reloadEnvSwitches() : await res.text());
    // The badge and the .env row in Guard rails read the same file; without this
    // they show the old switch until the page changes (principle 6).
    announceGuardRailsChanged();
  }

  const used = threads.map((thread) => workspaceOf(store.get().events.get(thread.id)));
  const workspaces = [...new Set([...used, ...Object.keys(current)])].filter((each) => each !== undefined).sort();
  return (
    <section className="settings-section">
      <h2>.env files</h2>
      <p className="notice">
        desk hides .env files from tools and commands, because they usually hold secrets; .env.example, .env.sample and
        .env.template stay readable. It hides private keys and credentials files the same way (.ssh/, id_rsa, *.pem, *.key,
        .npmrc, .netrc, .aws/credentials and the rest of the list in src/sandbox/secret-files.ts). Turning a workspace on lets
        its chats read all of them, and marks each of its chats while it is on. Writing a .env file stays refused either way.
      </p>
      <p className="notice">
        What it can't cover: a .env committed to git stays readable through git history (git show HEAD:.env). On Linux,
        commands are kept only from .env files at the top of the workspace; deeper ones are hidden from desk's file tools
        and search only. While it is off, desk runs Bun with BUN_OPTIONS=--no-env-file, so bun test and bun run work in a
        workspace that has one, without its variables. Other tools that load .env files themselves can fail there.
      </p>
      {error && <p className="error">{error}</p>}
      {workspaces.map((workspace) => (
        <SettingRow key={workspace} label={`Read .env files in ${workspace}`}>
          <input type="checkbox" checked={current[workspace] === true} onChange={(e) => void save(workspace, e.target.checked)} />
        </SettingRow>
      ))}
    </section>
  );
}

export const envFiles = definePackage({
  id: "env-files",
  slots: {
    "thread.mark": { render: EnvFilesMark },
    "chat.header": { render: EnvFilesBanner },
    "settings.section": { id: "env-files", title: ".env files", group: "Tools and safety", guardRail: true, render: EnvFilesSetting },
  },
});
