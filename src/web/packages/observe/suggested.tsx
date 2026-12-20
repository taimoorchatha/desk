// Suggested memories (docs/spec/observational-memory.md, decision 10): the
// lines the observer marked lasting, grouped by the chat that said them,
// waiting for the owner. Nothing interrupts a chat: they wait here, and as a
// count in the chat's meter menu. Keep for this folder shows; Keep for every
// chat and Dismiss show on hover or focus. Click a note to change its words
// before keeping it. The server side is src/observe/suggest.ts and
// src/http/observe.ts, which checks the text again.
import { type KeyboardEvent, useEffect, useState } from "react";
import { deskFetch, postJson } from "../../api.ts";
import { Shown } from "../../hidden.tsx";
import { SettingRow } from "../settings/row.tsx";
import "./suggested.css";

export const SUGGESTED_SECTION = "suggested-memories";

type Tag = "owner" | "from a file" | "from a tool";
type Suggestion = { observed: string; line: number; text: string; tag: Tag; thread: string; at: string };
type Chat = { thread: string; title: string; folder?: string; suggestions: Suggestion[] };
type Listing = { promote: "ask" | "never"; chats: Chat[] };
type Scope = "owner" | { folder: string };

export const suggestedCount = (count: number) => (count === 1 ? "1 suggested memory" : `${count} suggested memories`);

// Whose words a line reports, so a file's or a tool's never passes for the owner's.
const TAG_WORDS: Record<Tag, string> = { owner: "your words", "from a file": "from a file", "from a tool": "from a tool" };

function keepLine(line: { observed: string; line: number }, scope: Scope, text: string) {
  return postJson("/api/memory/suggested/keep", { observed: line.observed, line: line.line, scope, text });
}

// The words to keep, editable in place: Enter keeps them as they are, Escape
// puts back the words from before this edit. The row's text follows each key
// press, so a Keep clicked mid-edit saves what is typed.
function NoteText({ text, setText }: { text: string; setText: (text: string) => void }) {
  // The words as this edit began; null while not editing.
  const [before, setBefore] = useState<string | null>(null);
  const isEditing = before !== null;
  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      setText(before ?? text);
      return setBefore(null);
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    setBefore(null);
  }
  if (!isEditing) {
    return (
      <button type="button" className="suggested-text" title="Change the words" onClick={() => setBefore(text)}>
        <Shown text={text} />
      </button>
    );
  }
  return <textarea className="suggested-edit" aria-label="Change the words" autoFocus value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} />;
}

type RowProps = { suggestion: Suggestion; folder?: string; run: (send: () => Promise<unknown>) => Promise<void> };

function SuggestionRow({ suggestion, folder, run }: RowProps) {
  const [text, setText] = useState(suggestion.text);
  const pick = { observed: suggestion.observed, line: suggestion.line };
  return (
    <li className="suggested-row">
      <NoteText text={text} setText={setText} />
      <span className="suggested-tag">{TAG_WORDS[suggestion.tag]}</span>
      {folder !== undefined && (
        <button type="button" className="link" onClick={() => void run(() => keepLine(pick, { folder }, text))}>Keep for this folder</button>
      )}
      <span className="suggested-actions">
        <button type="button" className="link" onClick={() => void run(() => keepLine(pick, "owner", text))}>Keep for every chat</button>
        <button type="button" className="link" onClick={() => void run(() => postJson("/api/memory/suggested/dismiss", pick))}>Dismiss</button>
      </span>
    </li>
  );
}

// observational.promote lives in settings.json's observational block, which
// Settings → Observational memory also writes: the block is read fresh and
// only promote changes, so neither section undoes the other's fields.
async function setPromote(promote: "ask" | "never"): Promise<void> {
  const res = await deskFetch("/api/settings");
  if (!res.ok) throw new Error(await res.text());
  const observational = { ...((await res.json()).file?.observational ?? {}), promote };
  const put = await deskFetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: { observational } }) });
  if (!put.ok) throw new Error(await put.text());
}

export function SuggestedSection() {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    const res = await deskFetch("/api/memory/suggested").catch(() => null);
    if (!res?.ok) return setError(res ? await res.text() : "Can't reach desk. Is it running?");
    setListing(await res.json());
  }
  useEffect(() => {
    void load();
  }, []);

  // One change, then the list as desk now has it. A refusal shows desk's words.
  async function run(send: () => Promise<unknown>) {
    try {
      await send();
      setError(null);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
    await load();
  }

  if (!listing) return error ? <section className="settings-section"><h2>Suggested memories</h2><p className="error">{error}</p></section> : null;
  const isOn = listing.promote === "ask";
  return (
    <section className="settings-section suggested">
      <h2>Suggested memories</h2>
      <SettingRow label="Suggest memories from observations" help="Lines the observer marks as lasting wait here until you keep or dismiss them. Off, nothing is suggested; remember still asks.">
        <input type="checkbox" checked={isOn} onChange={(e) => void run(() => setPromote(e.target.checked ? "ask" : "never"))} />
      </SettingRow>
      {error && <p className="error">{error}</p>}
      {isOn && listing.chats.length === 0 && <p className="setting-help">No suggestions. Chats on observational memory suggest the lines their observer marks as lasting.</p>}
      {listing.chats.map((chat) => (
        <div key={chat.thread} className="suggested-chat">
          <h3>
            <a href={`#t-${chat.thread}`}>{chat.title}</a>
          </h3>
          <ul>
            {chat.suggestions.map((suggestion) => (
              <SuggestionRow key={`${suggestion.observed}:${suggestion.line}`} suggestion={suggestion} folder={chat.folder} run={run} />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

// "Keep as memory…" in the Observations panel: the same choice for one line.
type KeepProps = { line: { observed: string; line: number; text: string }; folder?: string; done: (kept: boolean) => void };

export function KeepForm({ line, folder, done }: KeepProps) {
  const [text, setText] = useState(line.text);
  const [error, setError] = useState<string | null>(null);
  async function keep(scope: Scope) {
    try {
      await keepLine(line, scope, text);
      done(true);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }
  return (
    <div className="suggested-keep">
      <textarea className="suggested-edit" aria-label="Memory to keep" value={text} onChange={(e) => setText(e.target.value)} />
      {folder !== undefined && <button type="button" className="link" onClick={() => void keep({ folder })}>Keep for this folder</button>}
      <button type="button" className="link" onClick={() => void keep("owner")}>Keep for every chat</button>
      <button type="button" className="link" onClick={() => done(false)}>Cancel</button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
