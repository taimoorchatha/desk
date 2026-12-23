// Settings → Skills (#120, docs/spec/m5a.md BF): the skills desk finds in
// your home folder, trusted as yours, and for each folder your chats use,
// "Trust this workspace" and that folder's skills, each approved by its exact
// text. Trust plus one approval lists a skill in new chats there. The server
// side is src/http/skills.ts. Skill text shows as plain text, never as HTML,
// with any hidden character marked.
import { useEffect, useState } from "react";
import type { SkillRow } from "../../../http/skills.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";
import { asFile, HiddenNote, Shown } from "../../hidden.tsx";
import { useStore, useThreads } from "../../store.ts";
import { SettingRow } from "../settings/row.tsx";
import "./skills.css";

type Skipped = { path: string; reason: string };
type Folder = { folder: string; trusted: boolean; skills: SkillRow[]; skipped: Skipped[] };
type Home = { home: SkillRow[]; homeSkipped: Skipped[]; trusted: string[]; problem: string | null };
type Review = { text: string; hash: string; files: string[] };

const STATES: Record<SkillRow["state"], string> = {
  home: "yours",
  approved: "approved",
  changed: "changed since you approved it",
  "not approved": "not approved",
};

async function readJson(path: string): Promise<any> {
  const res = await deskFetch(path).catch(() => null);
  if (!res) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

const query = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params)}`;

function workspaceOf(events: StoredEvent[] | undefined): string | undefined {
  const created = events?.find((event) => event.type === "thread.created");
  return (created?.data as EventData["thread.created"] | undefined)?.workspace;
}

function Skipped({ skipped }: { skipped: Skipped[] }) {
  if (skipped.length === 0) return null;
  return (
    <ul className="skills-skipped">
      {skipped.map((each) => (
        <li key={each.path}>
          Skipped {each.path}: {each.reason}
        </li>
      ))}
    </ul>
  );
}

// One folder skill: Review shows the text as it is now, and the approval is
// of that text only, so a change after the review is refused.
function FolderSkill({ folder, skill, onApproved }: { folder: string; skill: SkillRow; onApproved: () => void }) {
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    if (review) return setReview(null);
    try {
      setReview(await readJson(query("/api/skills/text", { workspace: folder, name: skill.name })));
      setError(null);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }

  async function approve(hash: string) {
    try {
      await postJson("/api/skills/approve", { workspace: folder, name: skill.name, hash });
      setReview(null);
      setError(null);
      onApproved();
    } catch (err) {
      setError(String(err));
    }
  }

  const needsApproval = skill.state !== "approved";
  return (
    <li className="skills-row">
      <span className="skills-name">
        <Shown text={skill.name} /> · {STATES[skill.state]}
      </span>
      <button type="button" className="link" onClick={() => void open()}>
        {review ? "Close" : needsApproval ? "Review to approve" : "Review"}
      </button>
      <p className="skills-description">
        <Shown text={skill.description} />
      </p>
      {error && <p className="error">{error}</p>}
      {review && (
        <div className="skills-review">
          <pre>
            <Shown text={asFile(review.text)} />
          </pre>
          <HiddenNote texts={[asFile(review.text)]} uses="The model reads them too." />
          {review.files.length > 0 && <p className="notice">Files beside it: {review.files.join(", ")}</p>}
          {needsApproval && <button onClick={() => void approve(review.hash)}>Approve this text</button>}
        </div>
      )}
    </li>
  );
}

function FolderRow({ folder, isTrusted, onTrust }: { folder: string; isTrusted: boolean; onTrust: (trusted: boolean) => Promise<void> }) {
  const [found, setFound] = useState<Folder | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      setFound(await readJson(query("/api/skills/folder", { workspace: folder })));
      setError(null);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }
  useEffect(() => {
    if (isTrusted) void load();
  }, [isTrusted]);

  return (
    <div className="skills-folder">
      <SettingRow label={`Trust this workspace: ${folder}`}>
        <input type="checkbox" checked={isTrusted} onChange={(e) => void onTrust(e.target.checked)} />
      </SettingRow>
      {error && <p className="error">{error}</p>}
      {isTrusted && found && found.skills.length === 0 && <p className="notice">No skills in this folder's .claude/skills or .agents/skills.</p>}
      {isTrusted && found && (
        <ul className="skills-list">
          {found.skills.map((skill) => <FolderSkill key={skill.name} folder={folder} skill={skill} onApproved={() => void load()} />)}
        </ul>
      )}
      {isTrusted && found && <Skipped skipped={found.skipped} />}
    </div>
  );
}

export function SkillsSection() {
  const store = useStore();
  const threads = useThreads(store);
  const [home, setHome] = useState<Home | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      setHome(await readJson("/api/skills"));
      setError(null);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function trust(workspace: string, trusted: boolean) {
    const init = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace, trusted }) };
    const res = await deskFetch("/api/skills/trust", init).catch(() => null);
    if (!res) return setError("Can't reach desk. Is it running?");
    if (!res.ok) return setError(await res.text());
    await load();
  }

  const trusted = home?.trusted ?? [];
  const used = threads.map((thread) => workspaceOf(store.get().events.get(thread.id)));
  const folders = [...new Set([...used, ...trusted])].filter((each) => each !== undefined).sort();
  return (
    <section className="settings-section skills-settings">
      <h2>Skills</h2>
      <p className="notice">
        Skills are instructions in a folder with a SKILL.md. A new chat lists the skills it finds and loads one only when a task
        needs it. Skills in your home folder (~/.claude/skills, ~/.agents/skills) count as yours, a third-party skill you
        installed there too. A folder's own skills are the repository's text: a new chat only counts them, until you trust the
        folder and approve each skill's exact text. A changed skill needs approving again, and a chat can't change a trusted
        folder's skills or agents.
      </p>
      {error && <p className="error">{error}</p>}
      {home?.problem && <p className="notice">desk can't read trust.json, so no folder is trusted: {home.problem}</p>}
      <h3>Your skills</h3>
      {home && home.home.length === 0 && <p className="notice">None in ~/.claude/skills or ~/.agents/skills.</p>}
      <ul className="skills-list">
        {home?.home.map((skill) => (
          <li key={skill.path} className="skills-row">
            <span className="skills-name">
              <Shown text={skill.name} />
            </span>
            <p className="skills-description">
              <Shown text={skill.description} />
            </p>
          </li>
        ))}
      </ul>
      {home && <Skipped skipped={home.homeSkipped} />}
      <h3>Folders</h3>
      {folders.length === 0 && <p className="notice">Folders your chats work in show here.</p>}
      {folders.map((folder) => (
        <FolderRow key={folder} folder={folder} isTrusted={trusted.includes(folder)} onTrust={(on) => trust(folder, on)} />
      ))}
    </section>
  );
}
