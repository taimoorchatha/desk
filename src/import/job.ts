// One import, run as a job (docs/spec/import.md, decisions 5 and 6). A Worker
// reads the source; desk's thread plans and writes. A check reads it once and
// counts what would come in, writing nothing. An import does the same check,
// so it knows the total for its progress and can refuse a full disk, then
// reads again and writes. Progress lives in memory, read by the Import screen.
import type { Database } from "bun:sqlite";
import { statfsSync } from "node:fs";
import type { StoredEvent } from "../types.ts";
import { existingRecords, keyOf, planFor, type ImportRecord, type Plan } from "./existing.ts";
import type { ReadProblem } from "./form.ts";
import type { FromWorker, WorkerStart } from "./worker.ts";
import { writeChat, type PreparedChat, type WriteDeps } from "./write.ts";

export type JobOptions = { reader: string; path: string; flagSecrets?: boolean; write: boolean };
// home: desk's data folder, whose disk the log grows on.
export type JobDeps = WriteDeps & { home: string; freeBytes?: (folder: string) => number };

export type JobProgress = {
  status: "checking" | "writing" | "done" | "cancelled" | "failed";
  chats: Record<Plan["kind"], number>;
  messages: number; // items to write
  written: number;
  bytes: number; // about how much the log grows
  // Totals, and only the first LISTED entries, so a small file can't fill memory.
  secrets: { count: number; byKind: Record<string, number>; byChat: { chat: string; count: number }[]; first: SecretFound[] };
  problems: { count: number; first: ReadProblem[] };
  error?: string;
};
export type SecretFound = { chat: string; message?: number; kind: string; mask: string; replaced: boolean };

export type Job = { batch: string; progress: JobProgress; cancel(): void; done: Promise<void> };

// From source the worker sits beside this file. In the compiled binary every
// module is bundled into one file at the root of Bun's embedded files, and the
// worker, a second entry point (scripts/build.ts), sits at import/worker.ts.
const isCompiled = import.meta.url.startsWith("file:///$bunfs/");
const WORKER_URL = new URL(isCompiled ? "./import/worker.ts" : "./worker.ts", import.meta.url).href;

const SPARE_BYTES = 1024 ** 3;
const LISTED = 100;
// One write job per database: each plans from the log as it stood when it
// read it, so two at once would both write the same chats.
const writing = new WeakSet<Database>();

function freeBytesOn(folder: string): number {
  const disk = statfsSync(folder);
  return disk.bavail * disk.bsize;
}

function megabytes(bytes: number): string {
  return `${Math.ceil(bytes / 1e6).toLocaleString("en-US")} MB`;
}

// Hands each chat the Worker reads to `take`, one at a time. Returns how many
// problems the reader found at the end of the source, or undefined on cancel;
// throws if the reader failed.
async function readAll(start: WorkerStart, signal: AbortSignal, take: (chat: PreparedChat) => unknown, onProblem: (problem: ReadProblem) => void): Promise<number | undefined> {
  const worker = new Worker(WORKER_URL);
  const waiting: FromWorker[] = [];
  let wake = () => {};
  worker.onmessage = (event: MessageEvent<FromWorker>) => {
    waiting.push(event.data);
    wake();
  };
  worker.onerror = (event) => {
    waiting.push({ failed: event.message });
    wake();
  };
  signal.addEventListener("abort", () => wake());
  worker.postMessage(start);
  try {
    while (!signal.aborted) {
      const message = waiting.shift();
      if (message === undefined) await new Promise<void>((resolve) => (wake = resolve));
      else if ("done" in message) return message.problems;
      else if ("failed" in message) throw new Error(message.failed);
      else if ("problem" in message) onProblem(message.problem);
      else {
        worker.postMessage("next");
        await take(message.chat);
      }
    }
  } finally {
    worker.terminate();
  }
}

export function startJob(deps: JobDeps, options: JobOptions): Job {
  const batch = crypto.randomUUID();
  const controller = new AbortController();
  const progress: JobProgress = {
    status: "checking",
    chats: { new: 0, same: 0, grown: 0, unfinished: 0, changed: 0 },
    messages: 0,
    written: 0,
    bytes: 0,
    secrets: { count: 0, byKind: {}, byChat: [], first: [] },
    problems: { count: 0, first: [] },
  };
  // Read at the start of each pass, so the write pass sees the log as it is.
  let records = new Map<string, ImportRecord>();
  const workerStart = (): WorkerStart => {
    const known: Record<string, number> = {};
    for (const [key, record] of records) known[key] = record.messages;
    return { reader: options.reader, path: options.path, secrets: options.flagSecrets ? "flag" : "replace", known };
  };

  function check(prepared: PreparedChat, plan: Plan): void {
    const { chat } = prepared;
    progress.chats[plan.kind]++;
    if (plan.kind === "same") return;
    const from = plan.kind === "grown" || plan.kind === "unfinished" ? plan.from : 0;
    // Only what this import writes: a grown or unfinished chat's title and
    // first items are already in the log.
    const writesTitle = plan.kind === "new" || plan.kind === "changed";
    const { secrets } = progress;
    let inChat = 0;
    for (const { kind, mask, replaced, message } of prepared.findings) {
      const isWritten = message === undefined ? writesTitle : message >= from;
      if (!isWritten) continue;
      inChat++;
      secrets.byKind[kind] = (secrets.byKind[kind] ?? 0) + 1;
      if (secrets.first.length < LISTED) secrets.first.push({ chat: prepared.label, message, kind, mask, replaced });
    }
    secrets.count += inChat;
    if (inChat > 0 && secrets.byChat.length < LISTED) secrets.byChat.push({ chat: prepared.label, count: inChat });
    progress.messages += chat.items.length - from;
    progress.bytes += Math.round((prepared.bytes * (chat.items.length - from)) / Math.max(chat.items.length, 1));
  }

  async function write(prepared: PreparedChat, plan: Plan): Promise<void> {
    let thread = plan.kind === "grown" || plan.kind === "unfinished" ? plan.thread : undefined;
    const onSlice = (events: StoredEvent[]) => {
      thread ??= events[0]?.thread;
      progress.written += events.filter((event) => event.type === "import.message").length;
    };
    const finished = await writeChat(deps, prepared, plan, batch, { signal: controller.signal, onSlice });
    if (!finished || thread === undefined) return;
    // A reader that names one key twice has its second chat planned against
    // what the first just wrote.
    const { source, id, items } = prepared.chat;
    const record: ImportRecord = { thread, messages: items.length, hash: prepared.hash, next: items.length, finished: true, importedOn: new Date().toISOString().slice(0, 10) };
    records.set(keyOf(source, id), record);
  }

  async function run(): Promise<void> {
    const planOf = (prepared: PreparedChat) => {
      const { source, id, items } = prepared.chat;
      return planFor(records.get(keyOf(source, id)), { count: items.length, ...prepared });
    };
    const noteProblem = (problem: ReadProblem) => {
      progress.problems.count++;
      progress.problems.first.push(problem);
    };
    records = existingRecords(deps.db);
    const problems = await readAll(workerStart(), controller.signal, (prepared) => check(prepared, planOf(prepared)), noteProblem);
    if (problems !== undefined) progress.problems.count = problems;
    if (!options.write || controller.signal.aborted) return;
    const free = (deps.freeBytes ?? freeBytesOn)(deps.home);
    if (progress.bytes > free - SPARE_BYTES) throw new Error(`This import needs about ${megabytes(progress.bytes)}, and the disk has ${megabytes(free)} free; desk keeps 1 GB spare.`);
    progress.status = "writing";
    records = existingRecords(deps.db);
    try {
      await readAll(workerStart(), controller.signal, (prepared) => write(prepared, planOf(prepared)), () => {});
    } finally {
      // A big import leaves a big WAL; checkpointing hands the space back now.
      // Another program reading desk.db (Litestream, `desk export`) blocks it,
      // and waiting would freeze every tab for the whole busy_timeout, so it
      // doesn't wait. If it's busy, the WAL file keeps its size until a later
      // import's checkpoint; SQLite still reuses the space inside it.
      const { timeout } = deps.db.query("PRAGMA busy_timeout").get() as { timeout: number };
      deps.db.run("PRAGMA busy_timeout = 0");
      deps.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      deps.db.run(`PRAGMA busy_timeout = ${timeout}`);
    }
  }

  async function runAlone(): Promise<void> {
    if (!options.write) return run();
    if (writing.has(deps.db)) throw new Error("Another import is writing to desk; wait for it to finish, or cancel it.");
    writing.add(deps.db);
    try {
      await run();
    } finally {
      writing.delete(deps.db);
    }
  }

  const done = runAlone().then(
    () => {
      progress.status = controller.signal.aborted ? "cancelled" : "done";
    },
    (error: unknown) => {
      progress.status = "failed";
      progress.error = error instanceof Error ? error.message : String(error);
    },
  );
  return { batch, progress, cancel: () => controller.abort(), done };
}
