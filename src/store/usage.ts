// Tokens spent per chat, day, provider and model, kept as each reply is stored
// so Activity never rereads history to add them up (invariant 5). Like the
// other tables it is only a fold of the log: rebuildProjections empties it and
// folds again. A day is the owner's local date, taken from the event's own
// clock stamp, so a rebuild puts every reply on the day it was made.
import type { Database } from "bun:sqlite";
import type { DeskEvent, EventData, Usage } from "../types.ts";
import { isLongPrompt, priceOf } from "../llm/prices.ts";
import type { Migration } from "./db.ts";

// Existing replies are folded in, so a desk from before this table still shows its month.
// The day index is what lets Activity read the month without scanning older rows:
// the primary key starts with the thread, so it can't answer a question about a day.
// "long" is 1 for a reply whose prompt was over its model's long-context line, which is
// priced higher (src/llm/prices.ts). The lines are copied into long_above below; a test
// compares this fold with a rebuild, so a price list that changes one shows up there.
export const usageMigration: Migration = {
  id: "core-009-usage-daily",
  sql: `
    CREATE TABLE usage_daily (
      thread TEXT NOT NULL,
      day TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      long INTEGER NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      PRIMARY KEY (thread, day, provider, model, long)
    ) WITHOUT ROWID;
    CREATE INDEX usage_daily_day ON usage_daily (day);
    INSERT INTO usage_daily
      SELECT thread, day, provider, model,
        COALESCE(input + cache_read + cache_write > long_above, 0) AS long,
        SUM(input), SUM(output), SUM(cache_read), SUM(cache_write)
      FROM (
        SELECT thread,
          strftime('%Y-%m-%d', CAST(substr(json_extract(raw, '$.at'), 1, 13) AS INTEGER) / 1000, 'unixepoch', 'localtime') AS day,
          COALESCE(json_extract(raw, '$.data.provider'), 'anthropic') AS provider,
          json_extract(raw, '$.data.model') AS model,
          COALESCE(json_extract(raw, '$.data.usage.input'), 0) AS input,
          COALESCE(json_extract(raw, '$.data.usage.output'), 0) AS output,
          COALESCE(json_extract(raw, '$.data.usage.cacheRead'), 0) AS cache_read,
          COALESCE(json_extract(raw, '$.data.usage.cacheWrite'), 0) AS cache_write,
          CASE
            WHEN json_extract(raw, '$.data.model') LIKE 'claude-haiku-5-5%' AND COALESCE(json_extract(raw, '$.data.provider'), 'anthropic') = 'anthropic' THEN 100000
            WHEN COALESCE(json_extract(raw, '$.data.provider'), 'anthropic') LIKE 'openai%' THEN 272000
          END AS long_above
        FROM events WHERE type = 'msg.assistant'
      )
      GROUP BY thread, day, provider, model, long;
  `,
};

export function localDay(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function projectUsage(db: Database, event: DeskEvent): void {
  if (event.type !== "msg.assistant") return;
  const data = event.data as EventData["msg.assistant"];
  const provider = data.provider ?? "anthropic";
  // A projection runs inside appendEvent's transaction, so one that throws would refuse the reply:
  // a usage that lacks a number counts as zero rather than failing the append.
  const usage: Usage = { input: data.usage.input ?? 0, output: data.usage.output ?? 0, cacheRead: data.usage.cacheRead ?? 0, cacheWrite: data.usage.cacheWrite ?? 0 };
  const isLong = isLongPrompt(priceOf(provider, data.model), usage);
  db.query(
    `INSERT INTO usage_daily (thread, day, provider, model, long, input, output, cache_read, cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (thread, day, provider, model, long) DO UPDATE SET input = input + excluded.input, output = output + excluded.output,
       cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`,
  ).run(event.thread, localDay(Number(event.at.slice(0, 13))), provider, data.model, isLong ? 1 : 0, usage.input, usage.output, usage.cacheRead, usage.cacheWrite);
}

// isLong: these are replies whose prompt was over the model's long-context line, priced apart
export type UsageRow = { thread: string; provider: string; model: string; isLong: boolean; today: Usage; month: Usage };

const none = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function add(into: Usage, more: Usage): void {
  into.input += more.input;
  into.output += more.output;
  into.cacheRead += more.cacheRead;
  into.cacheWrite += more.cacheWrite;
}

// This month's rows, summed per chat thread, model and prompt size, with today's part apart.
// One row per thread, day, model and prompt size in the month, however long the history.
export function usageThisMonth(db: Database, today: string): UsageRow[] {
  type Row = { thread: string; day: string; provider: string; model: string; long: number; input: number; output: number; cache_read: number; cache_write: number };
  const monthStart = `${today.slice(0, 8)}01`;
  const rows = db.query<Row, [string]>("SELECT * FROM usage_daily WHERE day >= ?").all(monthStart);
  const byKey = new Map<string, UsageRow>();
  for (const row of rows) {
    const key = `${row.thread}\0${row.provider}\0${row.model}\0${row.long}`;
    const total = byKey.get(key) ?? { thread: row.thread, provider: row.provider, model: row.model, isLong: row.long === 1, today: none(), month: none() };
    byKey.set(key, total);
    const spent: Usage = { input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write };
    add(total.month, spent);
    if (row.day === today) add(total.today, spent);
  }
  return [...byKey.values()];
}
