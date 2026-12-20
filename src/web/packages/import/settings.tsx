// Settings, Import (docs/spec/import.md, decision 9): one row per source desk
// has a reader for, then the recent imports, each with Undo or Restore.
import { useEffect, useState } from "react";
import "./import.css";
import { countText, dateText, getJson, hideBatch, readRecords, type ImportedRecordView, type SourceRow } from "./requests.ts";
import { SourceItem } from "./source-row.tsx";

const RECENT = 5;

type Batch = { batch: string; source: string; chats: number; importedAt: string; hidden: boolean };

// Records grouped by the import that wrote them, newest import first.
export function batchesOf(records: ImportedRecordView[]): Batch[] {
  const byBatch = new Map<string, Batch>();
  for (const record of records) {
    const batch = byBatch.get(record.batch) ?? { batch: record.batch, source: record.source, chats: 0, importedAt: record.importedAt, hidden: record.hidden };
    batch.chats += 1;
    if (record.importedAt > batch.importedAt) batch.importedAt = record.importedAt;
    byBatch.set(record.batch, batch);
  }
  return [...byBatch.values()].sort((a, b) => b.importedAt.localeCompare(a.importedAt));
}

// The built-in readers' names (src/import/readers/), kept here so that naming
// a record's source never has desk scan the disk for every source; a test
// checks they match. Settings passes the rows it read, which name any reader.
const READER_NAMES = new Map([
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["pi", "pi"],
  ["oh-my-pi", "oh-my-pi"],
  ["kiro", "Kiro CLI"],
  ["chatgpt", "ChatGPT export"],
  ["desk-import", "desk-import file"],
]);

// A reader's name, else the source as a desk-import file named it: text only.
export function sourceName(source: string, sources: SourceRow[] = []): string {
  return sources.find((each) => each.id === source)?.name ?? READER_NAMES.get(source) ?? source;
}

export function ImportSection() {
  const [sources, setSources] = useState<SourceRow[] | null>(null);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function loadBatches() {
    setBatches(batchesOf(await readRecords()));
  }
  useEffect(() => {
    getJson("/api/imports/sources")
      .then((rows) => setSources(Array.isArray(rows) ? rows : []))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    loadBatches().catch(() => {});
  }, []);

  async function setHidden(batch: string, hidden: boolean) {
    setError(null);
    try {
      await hideBatch(batch, hidden);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    await loadBatches().catch(() => {});
  }

  return (
    <section className="settings-section">
      <h2>Import</h2>
      <p className="notice">Bring chats from other tools into desk. Nothing leaves this machine.</p>
      {error && <p className="error">{error}</p>}
      <ul className="import-sources">
        {(sources ?? []).map((source) => <SourceItem key={source.id} source={source} onImported={() => void loadBatches().catch(() => {})} />)}
      </ul>
      {batches.length > 0 && (
        <>
          <h3>Recent imports</h3>
          <ul className="import-batches">
            {batches.slice(0, RECENT).map((batch) => (
              <li key={batch.batch}>
                {sourceName(batch.source, sources ?? [])} · {countText(batch.chats, "chat")} · {dateText(batch.importedAt)}
                {batch.hidden && " · undone"}{" "}
                <button type="button" className="link" onClick={() => void setHidden(batch.batch, !batch.hidden)}>{batch.hidden ? "Restore" : "Undo"}</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
