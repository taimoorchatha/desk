// Imported (docs/spec/import.md, decision 9): one row at the bottom of the
// thread list with how many records there are, and the list page at
// #imported, newest first by the chats' own dates, with a source filter and
// a search box. Records never mix into the main list.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EventData } from "../../../types.ts";
import type { ThreadsFooterProps } from "../../slots.tsx";
import { useStore, type ClientState, type Store } from "../../store.ts";
import "./import.css";
import { countText, dateText, readRecords, type ImportedRecordView } from "./requests.ts";
import { sourceName } from "./settings.tsx";

// An import changes the count once per chat it finishes, and each read of
// the list is work on desk's one thread, so the page reads it at most this often.
const REREAD_MS = 2_000;

// Finished, shown, unarchived records, read from the page's copy of the log:
// thread.created, import.complete and import.hidden reach it live.
export function countRecords(state: ClientState): number {
  let count = 0;
  for (const thread of state.threads.values()) {
    if (thread.kind !== "imported" || thread.archived) continue;
    const events = state.events.get(thread.id) ?? [];
    const isFinished = events.some((event) => event.type === "import.complete");
    const hidden = events.findLast((event) => event.type === "import.hidden")?.data as EventData["import.hidden"] | undefined;
    if (isFinished && hidden?.hidden !== true) count++;
  }
  return count;
}

// Counted again only when the thread list changed, which every event does.
let counted: { threads: ClientState["threads"]; count: number } | null = null;

function useRecordCount(store: Store): number {
  const snapshot = () => {
    const { threads } = store.get();
    if (counted?.threads !== threads) counted = { threads, count: countRecords(store.get()) };
    return counted.count;
  };
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

export function ImportedRow({ store, onPick }: ThreadsFooterProps) {
  const count = useRecordCount(store);
  if (count === 0) return null;
  return <a className="settings-link imported-link" href="#imported" onClick={onPick}>Imported ({count.toLocaleString("en-US")})</a>;
}

function recordLine(record: ImportedRecordView): string {
  const date = dateText(record.updatedAt ?? record.createdAt ?? record.importedAt);
  return `${sourceName(record.source)} · ${date} · ${countText(record.messages, "message")}`;
}

// Records nest as their source's chats did (import.md, decision 12): each
// under its parent when the parent is in the same list, else at the top. A
// loop of parents, which a hand-made file can hold, puts its first at the top.
export function nest(records: ImportedRecordView[]): { top: ImportedRecordView[]; under: Map<string, ImportedRecordView[]> } {
  const here = new Set(records.map((record) => record.thread));
  const under = new Map<string, ImportedRecordView[]>();
  const top: ImportedRecordView[] = [];
  for (const record of records) {
    const parent = record.parent !== undefined && here.has(record.parent) ? record.parent : undefined;
    if (parent === undefined) top.push(record);
    else if (under.has(parent)) under.get(parent)!.push(record);
    else under.set(parent, [record]);
  }
  const reached = new Set<string>();
  const reach = (record: ImportedRecordView) => {
    if (reached.has(record.thread)) return;
    reached.add(record.thread);
    for (const child of under.get(record.thread) ?? []) reach(child);
  };
  top.forEach(reach);
  for (const record of records) {
    if (reached.has(record.thread)) continue;
    top.push(record);
    reach(record);
  }
  return { top, under };
}

type Nested = ReturnType<typeof nest>;

// Titles and source names are the records' own words: text only. seen keeps
// a record that is its own ancestor from nesting forever.
function RecordItem({ record, nested, seen = new Set() }: { record: ImportedRecordView; nested: Nested; seen?: Set<string> }) {
  const inside = new Set([...seen, record.thread]);
  const children = (nested.under.get(record.thread) ?? []).filter((child) => !inside.has(child.thread));
  return (
    <li>
      <a href={`#t-${record.thread}`}>{record.title}</a>
      <div className="notice">{recordLine(record)}</div>
      {children.length > 0 && (
        <ul className="imported-list imported-children">
          {children.map((child) => <RecordItem key={child.thread} record={child} nested={nested} seen={inside} />)}
        </ul>
      )}
    </li>
  );
}

function RecordList({ records }: { records: ImportedRecordView[] }) {
  const nested = useMemo(() => nest(records), [records]);
  return (
    <ul className="imported-list">
      {nested.top.map((record) => <RecordItem key={record.thread} record={record} nested={nested} />)}
    </ul>
  );
}

export function ImportedPage() {
  const store = useStore();
  const count = useRecordCount(store);
  const [records, setRecords] = useState<ImportedRecordView[] | null>(null);
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const lastRead = useRef(0);
  // Read again when the count changes: an import, an undo or a restore. While
  // it keeps changing, one read waits for the window and takes in them all.
  useEffect(() => {
    const read = () => {
      lastRead.current = Date.now();
      readRecords().then(setRecords, (err) => setError(err instanceof Error ? err.message : String(err)));
    };
    const wait = lastRead.current + REREAD_MS - Date.now();
    if (wait <= 0) {
      read();
      return;
    }
    const timer = setTimeout(read, wait);
    return () => clearTimeout(timer);
  }, [count]);

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    const matches = (record: ImportedRecordView) => {
      const isFromSource = source === "" || record.source === source;
      return !record.hidden && isFromSource && record.title.toLowerCase().includes(words);
    };
    return (records ?? []).filter(matches);
  }, [records, source, query]);
  const sourcesHere = [...new Set((records ?? []).filter((record) => !record.hidden).map((record) => record.source))];
  const listed = useMemo(() => shown.filter((record) => !record.archived), [shown]);
  const archived = useMemo(() => shown.filter((record) => record.archived), [shown]);
  return (
    <div className="settings imported-page">
      <h1>Imported</h1>
      <p className="notice">Chats brought in from other tools, by their own dates. Type in one to continue it in a new chat.</p>
      {error && <p className="error">{error}</p>}
      <div className="imported-filters">
        <input aria-label="Search imported chats" placeholder="Search titles" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select aria-label="Source" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">Every source</option>
          {sourcesHere.map((each) => <option key={each} value={each}>{sourceName(each)}</option>)}
        </select>
      </div>
      {records !== null && records.length === 0 && <p className="notice">Nothing imported yet. Bring chats in from Settings, <a href="#settings/import">Import</a>.</p>}
      <RecordList records={listed} />
      {archived.length > 0 && (
        <details>
          <summary>Archived ({archived.length})</summary>
          <RecordList records={archived} />
        </details>
      )}
    </div>
  );
}
