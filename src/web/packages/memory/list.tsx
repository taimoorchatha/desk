// The memories in Settings → Memory (docs/spec/memory.md, decision 10): one
// quiet list, "Every chat" first, then one group per folder, newest first.
// Click a note to edit it in place; Forget and "⋯" show on hover or focus.
// What needs the owner stays in sight: a note a chat saved without asking
// carries a dot and Keep, and a folder's "save without asking" switch, a
// guard rail, shows with its warning. Every change goes to
// src/http/memory.ts, and the list is read again after it, so the page shows
// only what desk holds.
import { type KeyboardEvent, useContext, useEffect, useState } from "react";
import { announceGuardRailsChanged, deskFetch, postJson } from "../../api.ts";
import { Shown } from "../../hidden.tsx";
import { StoreContext, threadLabel, useStore, useThreads } from "../../store.ts";
import { SettingRow } from "../settings/row.tsx";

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

const SWITCH_WARNING =
  "On, a memory a chat here saves is kept with no card. It reaches new chats only through recall until you press Keep, and a memory for every chat still asks.";

// A memory forgotten in this visit stays, dimmed, with Undo; one forgotten
// before it is gone from the list. A folder whose switch is on has a group
// even with no memories, so a loosened switch is never out of sight; so does
// each folder a chat works in, so its switch and Add work before its first memory.
export function groupsOf(listing: Listing, forgottenHere: Set<string>, chatFolders: string[]): Group[] {
  const shown = listing.memories.filter((memory) => !memory.forgotten || forgottenHere.has(memory.id));
  const newestFirst = (a: Memory, b: Memory) => b.savedAt.localeCompare(a.savedAt);
  const everyChat = shown.filter((memory) => memory.scope === "owner").sort(newestFirst);
  const folderOf = (memory: Memory) => (memory.scope === "owner" ? null : memory.scope.folder);
  const folders = new Set([...shown.map(folderOf).filter((folder) => folder !== null), ...listing.saveWithoutAsking, ...chatFolders]);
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

type Run = (path: string, body?: unknown) => Promise<boolean>;
type RowProps = { memory: Memory; readOnly: boolean; run: Run; onForget: () => void };

function ChatLinks({ chats }: { chats: Memory["chats"] }) {
  return (
    <>
      {chats.map((chat, at) => (
        <span key={chat.id}>
          {at > 0 && ", "}
          <a href={`#t-${chat.id}`}>{chat.title}</a>
        </span>
      ))}
    </>
  );
}

// Forgotten in this visit: Undo, and the chats that started with it can be
// told, since their system prompt still holds its line.
function ForgottenRow({ memory, run }: { memory: Memory; run: Run }) {
  const [told, setTold] = useState(false);
  const count = memory.chats.length;
  const base = `/api/memory/${memory.id}`;
  async function tell() {
    if (await run(`${base}/tell`)) setTold(true);
  }
  return (
    <li className="memory-row forgotten">
      <span className="memory-text"><Shown text={memory.text} /></span>
      <span className="memory-note">
        Forgotten. <button type="button" className="link" onClick={() => void run(`${base}/restore`)}>Undo</button>
      </span>
      {count > 0 && (
        <span className="memory-note memory-tell">
          {count} {count === 1 ? "chat" : "chats"} started with this note.{" "}
          {told ? "Told." : <button type="button" className="link" onClick={() => void tell()}>Tell them</button>}
        </span>
      )}
    </li>
  );
}

function MemoryRow({ memory, readOnly, run, onForget }: RowProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [whoSaved, setWhoSaved] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const base = `/api/memory/${memory.id}`;

  // Only one forgotten in this visit is listed (groupsOf).
  if (memory.forgotten) return <ForgottenRow memory={memory} run={run} />;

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
  if (readOnly) {
    return (
      <li className="memory-row">
        {isUnreviewed && <span className="memory-dot" aria-label="Not reviewed" />}
        <span className="memory-text"><Shown text={memory.text} /></span>
      </li>
    );
  }
  return (
    <li className="memory-row">
      {isUnreviewed && <span className="memory-dot" aria-label="Not reviewed" />}
      {draft === null ? (
        <button type="button" className="memory-text" title="Edit" onClick={() => setDraft(memory.text)}>
          <Shown text={memory.text} />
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
          <button type="button" className="link" onClick={() => setConfirmDelete(true)}>Delete for good</button>
          {whoSaved && (
            <span className="memory-note">
              Saved by <SavedBy by={memory.by} />.
            </span>
          )}
        </span>
      )}
      {confirmDelete && (
        <span className="memory-note memory-confirm" role="alert">
          Delete this note for good? desk blanks its text in the log, and in every chat's remember, forget and recall that held it, and it can't be undone.
          {memory.chats.length > 0 && (
            <>
              {/* A thread.created event can't be redacted, and Tell them answers 404 once the id is purged. */}
              {" "}These chats started with it, and their system prompt keeps its line; desk can't take it out there, and after this Tell them can't reach them: <ChatLinks chats={memory.chats} />.
            </>
          )}{" "}
          <button type="button" className="link" onClick={() => void run(`${base}/purge`)}>Delete</button> · <button type="button" className="link" onClick={() => setConfirmDelete(false)}>Cancel</button>
        </span>
      )}
    </li>
  );
}

// "Let chats here save memories without asking": a guard rail, so its
// warning is always shown, and Guard rails' badge reads the rails again.
function FolderSwitch({ folder, isOn, problem, run }: { folder: string; isOn: boolean; problem?: string; run: Run }) {
  async function change(on: boolean) {
    if (await run("/api/memory/without-asking", { folder, on })) announceGuardRailsChanged();
  }
  return (
    <SettingRow label="Let chats here save memories without asking" warning={SWITCH_WARNING} help={problem ? `desk can't read the memory section of permissions.json, so every save asks: ${problem}` : undefined}>
      <input type="checkbox" checked={isOn} disabled={problem !== undefined} onChange={(e) => void change(e.target.checked)} />
    </SettingRow>
  );
}

function AddMemory({ scope, run }: { scope: MemoryScope; run: Run }) {
  const [text, setText] = useState("");
  const where = scope === "owner" ? "every chat" : "this folder";
  async function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || text.trim() === "") return;
    if (await run("/api/memory", { text, scope })) setText("");
  }
  return <input type="text" className="memory-add" aria-label={`Add a memory for ${where}`} placeholder={`Add a memory for ${where}`} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => void onKey(e)} />;
}

type GroupProps = { group: Group; listing: Listing; readOnly: boolean; run: Run; onForget: (id: string) => void };

function MemoryGroup({ group, listing, readOnly, run, onForget }: GroupProps) {
  const folder = group.scope === "owner" ? null : group.scope.folder;
  const isLoosened = folder !== null && listing.saveWithoutAsking.includes(folder);
  return (
    <div className="memory-group">
      <h3>
        {group.title}
        {isLoosened && <span className="settings-rail-mark">guard rail loosened</span>}
      </h3>
      {folder !== null && <FolderSwitch folder={folder} isOn={isLoosened} problem={listing.problem} run={run} />}
      {!readOnly && <AddMemory scope={group.scope} run={run} />}
      <ul>
        {group.memories.map((memory) => (
          <MemoryRow key={memory.id} memory={memory} readOnly={readOnly} run={run} onForget={() => onForget(memory.id)} />
        ))}
      </ul>
    </div>
  );
}

// readOnly: the owner turned memory off, so nothing here changes a note.
export function MemoryList({ readOnly }: { readOnly: boolean }) {
  const threads = useThreads(useStore());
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

  // Marked first, so the list read after the forget keeps the row in sight.
  async function forget(id: string) {
    setForgottenHere(new Set([...forgottenHere, id]));
    await run(`/api/memory/${id}/forget`);
  }

  if (!listing) return error ? <p className="error">{error}</p> : null;
  const chatFolders = threads.map((thread) => thread.workspace).filter((workspace) => workspace !== undefined);
  return (
    <div className="memory-list">
      {error && <p className="error">{error}</p>}
      {groupsOf(listing, forgottenHere, chatFolders).map((group) => (
        <MemoryGroup key={group.key} group={group} listing={listing} readOnly={readOnly} run={run} onForget={(id) => void forget(id)} />
      ))}
    </div>
  );
}
