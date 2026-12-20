// The memories in Settings → Memory (docs/spec/memory.md, decision 10): one
// quiet list, "Every chat" first, then one group per folder, newest first.
// Click a note to edit it in place; Forget and "⋯" show on hover or focus.
// What needs the owner stays in sight: a note a chat saved without asking
// carries a dot and Keep. Every change goes to src/http/memory.ts, and the
// list is read again after it, so the page shows only what desk holds.
import { type KeyboardEvent, useContext, useEffect, useState } from "react";
import { deskFetch, postJson } from "../../api.ts";
import { StoreContext, threadLabel } from "../../store.ts";

export type MemoryScope = "owner" | { folder: string };
type MemoryBy = { owner: true } | { thread: string; asked: string } | { import: string };
export type Memory = {
  id: string;
  text: string;
  scope: MemoryScope;
  by: MemoryBy;
  reviewed: boolean;
  forgotten: boolean;
  savedAt: string;
  // Chats whose system prompt pinned it.
  chats: { id: string; title: string }[];
};
export type Listing = { memories: Memory[]; saveWithoutAsking: string[]; problem?: string };

type Group = { key: string; title: string; scope: MemoryScope; memories: Memory[] };

// A memory forgotten in this visit stays, dimmed, with Undo; one forgotten
// before it is gone from the list.
export function groupsOf(listing: Listing, forgottenHere: Set<string>): Group[] {
  const shown = listing.memories.filter((memory) => !memory.forgotten || forgottenHere.has(memory.id));
  const newestFirst = (a: Memory, b: Memory) => b.savedAt.localeCompare(a.savedAt);
  const everyChat = shown.filter((memory) => memory.scope === "owner").sort(newestFirst);
  const folderOf = (memory: Memory) => (memory.scope === "owner" ? null : memory.scope.folder);
  const folders = new Set(shown.map(folderOf).filter((folder) => folder !== null));
  const groups: Group[] = [{ key: "owner", title: "Every chat", scope: "owner", memories: everyChat }];
  for (const folder of [...folders].sort()) {
    const memories = shown.filter((memory) => folderOf(memory) === folder).sort(newestFirst);
    groups.push({ key: folder, title: folder, scope: { folder }, memories });
  }
  return groups;
}

async function readListing(): Promise<Listing> {
  const res = await deskFetch("/api/memory").catch(() => null);
  if (!res) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function SavedBy({ by }: { by: MemoryBy }) {
  const store = useContext(StoreContext);
  if ("owner" in by) return <>you</>;
  if ("import" in by) return <>an import</>;
  // The chat's name as the sidebar shows it, when this page knows the chat.
  const name = (store ? threadLabel(store.get(), by.thread) : undefined) ?? "a chat";
  return <a href={`#t-${by.thread}`}>{name}</a>;
}

type RowProps = { memory: Memory; run: (path: string, body?: unknown) => Promise<boolean>; onForget: () => void; onUndo: () => void };

function MemoryRow({ memory, run, onForget, onUndo }: RowProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [whoSaved, setWhoSaved] = useState(false);
  const base = `/api/memory/${memory.id}`;

  // Only one forgotten in this visit is listed (groupsOf).
  if (memory.forgotten) {
    return (
      <li className="memory-row forgotten">
        <span className="memory-text">{memory.text}</span>
        <span className="memory-note">
          Forgotten. <button type="button" className="link" onClick={onUndo}>Undo</button>
        </span>
      </li>
    );
  }

  // Enter saves; Shift+Enter is a new line; Escape leaves the note as it was.
  async function onEditKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") return setDraft(null);
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    const isUnchanged = draft === memory.text;
    if (isUnchanged) return setDraft(null);
    if (await run(`${base}/edit`, { text: draft })) setDraft(null);
  }

  const isUnreviewed = !memory.reviewed;
  return (
    <li className="memory-row">
      {isUnreviewed && <span className="memory-dot" aria-label="Not reviewed" />}
      {draft === null ? (
        <button type="button" className="memory-text" title="Edit" onClick={() => setDraft(memory.text)}>
          {memory.text}
        </button>
      ) : (
        <textarea className="memory-edit" aria-label="Edit memory" autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => void onEditKey(e)} />
      )}
      {isUnreviewed && (
        <span className="memory-note">
          saved by <SavedBy by={memory.by} /> without asking · <button type="button" className="link" onClick={() => void run(`${base}/review`)}>Keep</button>
        </span>
      )}
      <span className="memory-actions">
        <button type="button" className="link" onClick={onForget}>Forget</button>
        <button type="button" className="more" aria-label="More for this memory" aria-expanded={menu} onClick={() => setMenu(!menu)}>⋯</button>
      </span>
      {menu && (
        <span className="memory-menu">
          <button type="button" className="link" onClick={() => setWhoSaved(!whoSaved)}>Who saved this</button>
          {whoSaved && (
            <span className="memory-note">
              Saved by <SavedBy by={memory.by} />.
            </span>
          )}
        </span>
      )}
    </li>
  );
}

function AddMemory({ scope, run }: { scope: MemoryScope; run: (path: string, body?: unknown) => Promise<boolean> }) {
  const [text, setText] = useState("");
  const where = scope === "owner" ? "every chat" : "this folder";
  async function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || text.trim() === "") return;
    if (await run("/api/memory", { text, scope })) setText("");
  }
  return <input type="text" className="memory-add" aria-label={`Add a memory for ${where}`} placeholder={`Add a memory for ${where}`} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => void onKey(e)} />;
}

export function MemoryList() {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forgottenHere, setForgottenHere] = useState<Set<string>>(new Set());

  async function load(): Promise<void> {
    try {
      setListing(await readListing());
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }
  useEffect(() => {
    void load();
  }, []);

  // One change, then the list as desk now has it. A refusal shows desk's words.
  async function run(path: string, body?: unknown): Promise<boolean> {
    try {
      await postJson(path, body ?? {});
      setError(null);
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    } finally {
      await load();
    }
  }

  async function forget(id: string) {
    if (!(await run(`/api/memory/${id}/forget`))) return;
    setForgottenHere(new Set([...forgottenHere, id]));
  }
  async function undo(id: string) {
    if (!(await run(`/api/memory/${id}/restore`))) return;
    setForgottenHere(new Set([...forgottenHere].filter((each) => each !== id)));
  }

  if (!listing) return error ? <p className="error">{error}</p> : null;
  return (
    <div className="memory-list">
      {error && <p className="error">{error}</p>}
      {groupsOf(listing, forgottenHere).map((group) => (
        <div key={group.key} className="memory-group">
          <h3>{group.title}</h3>
          <AddMemory scope={group.scope} run={run} />
          <ul>
            {group.memories.map((memory) => (
              <MemoryRow key={memory.id} memory={memory} run={run} onForget={() => void forget(memory.id)} onUndo={() => void undo(memory.id)} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
