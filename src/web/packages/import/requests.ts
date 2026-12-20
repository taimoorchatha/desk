// What the import package reads from desk (src/http/imports.ts) and from a
// record's own events, and the words it shows for counts. Every request goes
// through deskFetch.
import { useEffect, useState } from "react";
import type { ImportedRecordView } from "../../../http/imports.ts";
import type { JobProgress } from "../../../import/job.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";

export type { ImportedRecordView, JobProgress };
export type SourceRow = { id: string; name: string; confidence: string; path?: string; chats?: number };
export type JobView = { id: string; source: string; write: boolean; progress: JobProgress };

// A refusal throws with the server's words, as postJson does for a POST.
export async function getJson(path: string): Promise<any> {
  const res = await deskFetch(path).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error((await res.text()) || "desk refused that without saying why.");
  return res.json();
}

export async function readRecords(): Promise<ImportedRecordView[]> {
  const answer = await getJson("/api/imports/records");
  return Array.isArray(answer?.records) ? answer.records : [];
}

export function hideBatch(batch: string, hidden: boolean): Promise<unknown> {
  return postJson(`/api/imports/batches/${encodeURIComponent(batch)}/hide`, { hidden });
}

export function isRunning(progress: JobProgress): boolean {
  return progress.status === "checking" || progress.status === "writing";
}

// The progress is in desk's memory; the screen reads it once a second until
// the job ends, or until `isGone` says nobody is looking any more.
export async function follow(id: string, onProgress: (view: JobView) => void, isGone: () => boolean, waitMs = 1000): Promise<void> {
  while (!isGone()) {
    const view: JobView = await getJson(`/api/imports/jobs/${encodeURIComponent(id)}`);
    if (isGone()) return;
    onProgress(view);
    if (!isRunning(view.progress)) return;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

export const numberText = (n: number) => n.toLocaleString("en-US");

export function countText(n: number, one: string, many = `${one}s`): string {
  return `${numberText(n)} ${n === 1 ? one : many}`;
}

export function dateText(iso: string | undefined): string {
  const time = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(time)) return "";
  return new Date(time).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// The chats an import would write: everything but those already here.
export function toImport(progress: JobProgress): number {
  const { chats } = progress;
  return chats.new + chats.grown + chats.unfinished + chats.changed;
}

// Read each time a view opens: a desk-import source no reader names shows as itself.
export function useSources(): SourceRow[] {
  const [rows, setRows] = useState<SourceRow[]>([]);
  useEffect(() => {
    getJson("/api/imports/sources").then((answer) => setRows(Array.isArray(answer) ? answer : []), () => {});
  }, []);
  return rows;
}

// What a record's small events say: where it came from, how many messages it
// has once finished, and whether its import was undone.
export function recordFacts(events: StoredEvent[]) {
  const created = events.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  const complete = events.findLast((event) => event.type === "import.complete")?.data as EventData["import.complete"] | undefined;
  const hidden = events.findLast((event) => event.type === "import.hidden")?.data as EventData["import.hidden"] | undefined;
  return { imported: created?.imported, messages: complete?.messages, isHidden: hidden?.hidden === true };
}
