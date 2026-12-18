// metrics.db: how desk itself is doing, one row per minute and series. It sits
// beside desk.db but is a separate file on purpose: it is never in the event
// log, never synced, never backed up and never sent anywhere, and deleting it
// loses nothing that is true (docs/spec/pool.md, "Always-on metrics").
import { openDb, migrate, type Migration } from "./db.ts";

export type Rollup = { p50: number; p95: number; p99: number; max: number; count: number };
export type RollupRow = Rollup & { minute: number; series: string };

const MINUTE_MS = 60_000;
export const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export const metricsMigrations: Migration[] = [
  {
    id: "metrics-001-rollups",
    sql: `CREATE TABLE rollups (
      minute INTEGER NOT NULL,
      series TEXT NOT NULL,
      p50 REAL NOT NULL, p95 REAL NOT NULL, p99 REAL NOT NULL, max REAL NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (series, minute)
    ) WITHOUT ROWID`,
  },
];

// Nearest-rank percentiles. Null for no samples: a minute with nothing to say has no row.
export function summarize(samples: number[]): Rollup | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (percent: number) => sorted[Math.ceil((percent / 100) * sorted.length) - 1]!;
  return { p50: at(50), p95: at(95), p99: at(99), max: sorted.at(-1)!, count: sorted.length };
}

export function openMetrics(path: string, now: () => number = Date.now) {
  const db = openDb(path);
  migrate(db, metricsMigrations);

  const upsert = db.query(
    `INSERT INTO rollups (minute, series, p50, p95, p99, max, count) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (series, minute) DO UPDATE SET
       p50 = MAX(p50, excluded.p50), p95 = MAX(p95, excluded.p95), p99 = MAX(p99, excluded.p99),
       max = MAX(max, excluded.max), count = count + excluded.count`,
  );
  const select = db.query<RollupRow, [string, number]>(
    "SELECT minute, series, p50, p95, p99, max, count FROM rollups WHERE series = ? AND minute >= ? ORDER BY minute",
  );
  const deleteOld = db.query("DELETE FROM rollups WHERE minute < ?");

  // Two summaries for one minute and series (two tabs, or a late tick) are merged,
  // not replaced, so a stall in either still shows. Counts add and each percentile
  // takes the larger of the two: an upper bound, since the samples are gone.
  function record(series: string, rollup: Rollup, at: number = now()): void {
    const minute = Math.floor(at / MINUTE_MS) * MINUTE_MS;
    upsert.run(minute, series, rollup.p50, rollup.p95, rollup.p99, rollup.max, rollup.count);
  }

  function recordSamples(series: string, samples: number[], at: number = now()): void {
    const rollup = summarize(samples);
    if (rollup) record(series, rollup, at);
  }

  function read(series: string, sinceMs: number): RollupRow[] {
    return select.all(series, sinceMs);
  }

  function prune(): void {
    deleteOld.run(now() - KEEP_MS);
  }

  return { record, recordSamples, read, prune, close: () => db.close() };
}

export type Metrics = ReturnType<typeof openMetrics>;
