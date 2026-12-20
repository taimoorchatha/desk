// The project-instruction parts of Settings → Memory (docs/spec/memory.md,
// decision 10): "Your instructions", the owner's $DESK_HOME/AGENTS.md, and
// the folders whose files the owner approved, each with Review and "Stop
// using" behind "⋯". File text shows as plain text, never as HTML, with any
// hidden character marked.
import { useEffect, useState } from "react";
import { deskFetch, postJson } from "../../api.ts";
import { asFile, HiddenNote, Shown } from "../../hidden.tsx";
import { SettingRow } from "../settings/row.tsx";

const JSON_HEADERS = { "content-type": "application/json" };

async function readJson(path: string): Promise<any> {
  const res = await deskFetch(path).catch(() => null);
  if (!res) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`;
}

export function YourInstructions() {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    readJson("/api/instructions/home")
      .then((home) => setText(home.text))
      .catch((err) => setError(String(err.message)));
  }, []);

  async function save() {
    const init = { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ text }) };
    const res = await deskFetch("/api/instructions/home", init).catch(() => null);
    setSaved(res?.ok ?? false);
    setError(res?.ok ? null : res ? await res.text() : "Can't reach desk. Is it running?");
  }

  if (text === null) return error ? <p className="error">{error}</p> : null;
  const help = `Every new chat starts with this, after the system prompt. ${size(new TextEncoder().encode(text).length)} of 16 KB.`;
  return (
    <>
      <SettingRow label="Your instructions" help={help} wide>
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setSaved(false);
          }}
        />
      </SettingRow>
      {error && <p className="error">{error}</p>}
      <div className="settings-actions">
        <button onClick={() => void save()}>Save</button>
        {saved && <span className="notice">Saved.</span>}
      </div>
    </>
  );
}

type Approved = { folder: string; files: string[] };
type Reviewed = { name: string; text: string | null; state?: string };

// The approved file as the walk finds it now, from the folder that holds it.
async function reviewFile(folder: string, name: string): Promise<Reviewed> {
  const path = `${folder}/${name}`;
  const holder = path.slice(0, path.lastIndexOf("/"));
  const query = `workspace=${encodeURIComponent(holder)}&path=${encodeURIComponent(path)}`;
  try {
    const file = await readJson(`/api/instructions/file?${query}`);
    return { name, text: file.text, state: file.state };
  } catch {
    return { name, text: null };
  }
}

function ApprovedRow({ entry, onStop }: { entry: Approved; onStop: () => void }) {
  const [menu, setMenu] = useState(false);
  const [reviewed, setReviewed] = useState<Reviewed[] | null>(null);

  async function review() {
    setReviewed(reviewed ? null : await Promise.all(entry.files.map((name) => reviewFile(entry.folder, name))));
  }

  return (
    <li className="memory-row">
      <span className="memory-folder">
        {entry.folder} · {entry.files.join(", ")}
      </span>
      <span className="memory-actions">
        <button type="button" className="more" aria-label={`More for ${entry.folder}`} aria-expanded={menu} onClick={() => setMenu(!menu)}>⋯</button>
      </span>
      {menu && (
        <span className="memory-menu">
          <button type="button" className="link" onClick={() => void review()}>Review</button>
          <button type="button" className="link" onClick={onStop}>Stop using</button>
        </span>
      )}
      {reviewed?.map((file) => (
        <div key={file.name} className="memory-review">
          <p className="memory-note">
            {file.name}
            {file.text === null && " is no longer there."}
            {file.state === "changed" && " changed since you approved it; new chats there will ask again."}
          </p>
          {file.text !== null && <pre><Shown text={asFile(file.text)} /></pre>}
          {file.text !== null && <HiddenNote texts={[asFile(file.text)]} uses="Chats that use this file read them too." />}
        </div>
      ))}
    </li>
  );
}

export function ApprovedFolders() {
  const [listed, setListed] = useState<{ folders: Approved[]; problem: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      setListed(await readJson("/api/instructions/approved"));
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function stop(folder: string) {
    try {
      await postJson("/api/instructions/forget", { folder });
      setError(null);
    } catch (err) {
      setError(String(err));
    }
    await load();
  }

  return (
    <>
      <h3>Approved instruction files</h3>
      {error && <p className="error">{error}</p>}
      {listed?.problem && <p className="notice">desk can't read trust.json, so no folder's files load: {listed.problem}</p>}
      {listed && listed.folders.length === 0 && !listed.problem && <p className="notice">None yet. A new chat asks the first time a folder has an AGENTS.md or CLAUDE.md.</p>}
      <ul className="memory-approved">
        {listed?.folders.map((entry) => <ApprovedRow key={entry.folder} entry={entry} onStop={() => void stop(entry.folder)} />)}
      </ul>
    </>
  );
}
