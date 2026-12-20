// Tokens spent per chat, day, provider and model, kept as each reply is stored
// so Activity never rereads history to add them up (invariant 5). Like the
// other tables it is only a fold of the log: rebuildProjections empties it and
// folds again. A day is the owner's local date, taken from the event's own
// clock stamp, so a rebuild puts every reply on the day it was made.
import type { Database } from "bun:sqlite";
import type { DeskEvent, Usage } from "../types.ts";
import { ANTHROPIC_PRICES } from "../llm/anthropic-prices.ts";
import { OPENAI_PRICES } from "../llm/openai/prices.ts";
import { isLongPrompt, priceOf } from "../llm/prices.ts";
import { type BilledCall, billedCall } from "./billed.ts";
import type { Migration } from "./db.ts";

// Each priced model's long-context line, as a CASE over the provider and model columns
// that matches them as priceOf does: an Anthropic chat, or an endpoint whose kind is
// openai ("openai", "openai-2"), and the model's name with or without a date on the end.
function longAboveSql(): string {
  const providers = [
    { matches: "provider = 'anthropic'", list: ANTHROPIC_PRICES },
    { matches: "(provider = 'openai' OR (provider GLOB 'openai-[0-9]*' AND substr(provider, 8) NOT GLOB '*[^0-9]*'))", list: OPENAI_PRICES },
  ];
  const lines: string[] = [];
  for (const { matches, list } of providers) {
    for (const [model, price] of Object.entries(list.prices)) {
      if (!price.long) continue;
      const name = model.replaceAll("'", "''");
      lines.push(`WHEN ${matches} AND (model = '${name}' OR model GLOB '${name}-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]') THEN ${price.long.above}`);
    }
  }
  if (lines.length === 0) return "NULL";
  return `(CASE ${lines.join(" ")} END)`;
}

// Existing replies are folded in, so a desk from before this table still shows its month.
// The day index is what lets Activity read the month without scanning older rows:
// the primary key starts with the thread, so it can't answer a question about a day.
// "long" is 1 for a reply whose prompt was over its model's long-context line, which is
// priced higher (src/llm/prices.ts). longAboveSql writes the lines in; a test compares
// this fold with a rebuild, so the two can't drift apart unnoticed.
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
        COALESCE(input + cache_read + cache_write > ${longAboveSql()}, 0) AS long,
        SUM(input), SUM(output), SUM(cache_read), SUM(cache_write)
      FROM (
        SELECT thread,
          strftime('%Y-%m-%d', CAST(substr(json_extract(raw, '$.at'), 1, 13) AS INTEGER) / 1000, 'unixepoch', 'localtime') AS day,
          COALESCE(json_extract(raw, '$.data.provider'), 'anthropic') AS provider,
          json_extract(raw, '$.data.model') AS model,
          COALESCE(json_extract(raw, '$.data.usage.input'), 0) AS input,
          COALESCE(json_extract(raw, '$.data.usage.output'), 0) AS output,
          COALESCE(json_extract(raw, '$.data.usage.cacheRead'), 0) AS cache_read,
          COALESCE(json_extract(raw, '$.data.usage.cacheWrite'), 0) AS cache_write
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

// The triage worker's call when a chat under another finishes (docs/spec/child-chats.md,
// decision 13) is stored on the parent, so the parent's row and budget count it.
// A package event, so its shape is checked here: a projection that threw would refuse the append.
function triageCall(event: DeskEvent): BilledCall | undefined {
  if (event.type !== "child.triaged") return undefined;
  const data = event.data as { provider?: string; model?: unknown; usage?: Partial<Usage> };
  const isBilled = typeof data.model === "string" && data.usage !== undefined;
  if (!isBilled) return undefined;
  const usage: Usage = { input: data.usage!.input ?? 0, output: data.usage!.output ?? 0, cacheRead: data.usage!.cacheRead ?? 0, cacheWrite: data.usage!.cacheWrite ?? 0 };
  return { provider: data.provider ?? "anthropic", model: data.model as string, usage };
}

export function projectUsage(db: Database, event: DeskEvent): void {
  const call = billedCall(event) ?? triageCall(event);
  if (!call) return;
  const { provider, model, usage } = call;
  const isLong = isLongPrompt(priceOf(provider, model), usage);
  db.query(
    `INSERT INTO usage_daily (thread, day, provider, model, long, input, output, cache_read, cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (thread, day, provider, model, long) DO UPDATE SET input = input + excluded.input, output = output + excluded.output,
       cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`,
  ).run(event.thread, localDay(Number(event.at.slice(0, 13))), provider, model, isLong ? 1 : 0, usage.input, usage.output, usage.cacheRead, usage.cacheWrite);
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
