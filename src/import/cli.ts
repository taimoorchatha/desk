// `desk import` (docs/spec/import.md, decisions 6 and 9): the readers, job and
// writer that Settings, Import uses, run from the command line. Writing here
// is fastest while desk is stopped, and two writers would plan from the same
// log, so an import, undo or restore refuses while desk runs, and holds desk's
// link socket while it writes. The list and a dry run write nothing, so they
// work either way.
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { ImportArgs } from "../cli/args.ts";
import { userHome } from "../config.ts";
import { guardMigrations } from "../http/guard.ts";
import { holdLinkSocket } from "../http/busy-socket.ts";
import { linkSocketPath } from "../http/link.ts";
import { hideBatchMemories } from "../memory/transfer.ts";
import { createClock } from "../node/clock.ts";
import { nodeId } from "../node/identity.ts";
import { adoptMachineKey } from "../node/key.ts";
import { createSearchIndex } from "../search/index.ts";
import { readSettings } from "../settings/file.ts";
import { migrate, openDb } from "../store/db.ts";
import { appendEvent, coreMigrations, newestAt } from "../store/events.ts";
import { FILE_LIMITS, type FileLimits } from "./files.ts";
import { startJob, type JobProgress } from "./job.ts";
import { builtinReaders } from "./readers/index.ts";
import { STOPPED_DESK } from "./write.ts";

export type Io = { out(text: string): void; err(text: string): void };
const consoleIo: Io = { out: (text) => console.log(text), err: (text) => console.error(text) };

const RUNNING = "desk is running: import from Settings, Import, or stop desk first";
const WRITING = "another desk import is writing to this desk; wait for it to finish";

const fileLimitsSchema = z.object({ file: z.number().int().positive(), batch: z.number().int().positive() }).partial();

export async function runImportCommand(args: ImportArgs, home: string, json: boolean, io: Io = consoleIo): Promise<number> {
  if (args.verb === "list") return listSources(json, io);
  if (args.verb === "run") return runSource(args, home, json, io);
  return hideBatch(args.batch, args.verb === "undo", home, json, io);
}

// Asked as serve.ts asks: only a running desk answers on its link socket, and
// a socket file a crash left behind refuses the connection. An import that
// holds the socket answers 503, with why.
async function whyNotWrite(home: string): Promise<string | undefined> {
  const answer = await fetch("http://desk/", { unix: linkSocketPath(home), signal: AbortSignal.timeout(2000) }).catch(() => null);
  if (answer === null) return undefined;
  if (answer.status === 503) return answer.text();
  return RUNNING;
}

type Server = ReturnType<typeof holdLinkSocket>;

function bindLinkSocket(path: string): Server | Error {
  try {
    return holdLinkSocket(path, WRITING);
  } catch (err) {
    return err as Error;
  }
}

const isTaken = (bound: Server | Error) => bound instanceof Error && (bound as { code?: string }).code === "EADDRINUSE";

// Before an import, undo or restore writes: refuses while desk or another
// import runs, and makes the home private as serve.ts does. Then it holds the
// link socket to the end, as serve.ts holds it straight after its probe, so a
// desk or import started meanwhile refuses in turn. Returns why it refuses,
// or the socket it holds.
async function claimHome(home: string, io: Io): Promise<string | Server | undefined> {
  const refusal = await whyNotWrite(home);
  if (refusal !== undefined) return refusal;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // mkdirSync's mode only applies when it creates the folder, and only the
  // owner may read desk.db and the chats in it.
  const othersHaveAccess = (statSync(home).mode & 0o077) !== 0;
  if (othersHaveAccess) {
    chmodSync(home, 0o700);
    io.err(`desk: made ${home} private to you`);
  }

  // The file is removed only once a bind fails and a second probe finds no
  // one, so of two imports started together only one gets the socket.
  const path = linkSocketPath(home);
  let bound = bindLinkSocket(path);
  if (isTaken(bound)) {
    const again = await whyNotWrite(home);
    if (again !== undefined) return again;
    rmSync(path, { force: true }); // left by a desk or import that crashed
    bound = bindLinkSocket(path);
  }
  if (isTaken(bound)) return WRITING;
  if (!(bound instanceof Error)) return bound;
  // As serve.ts does where no socket can be made, e.g. a path too long for one.
  io.err(`desk: can't hold ${path} while this writes, so a desk started meanwhile won't know: ${bound.message}`);
  return undefined;
}

// As a starting desk opens its data, so the events go in as this desk's node.
async function openForWriting(home: string) {
  const db = openDb(join(home, "desk.db"));
  migrate(db, [...coreMigrations, ...guardMigrations], join(home, "desk.db.backup"));
  await adoptMachineKey(db, home);
  const clock = createClock(Date.now, newestAt(db) ?? undefined);
  return { db, node: nodeId(db), clock };
}

// A dry run changes nothing, desk.db included: with no data yet, it checks
// against an empty log.
function openForChecking(home: string): Database {
  const file = join(home, "desk.db");
  if (existsSync(file)) return openDb(file);
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  return db;
}

// settings.json's import.fileLimits (decision 8). The settings schema doesn't
// name it, so it is checked here, where it is read.
function fileLimitsFrom(home: string, io: Io): FileLimits {
  const { settings } = readSettings(join(home, "settings.json"));
  const given = (settings as { import?: { fileLimits?: unknown } }).import?.fileLimits;
  if (given === undefined) return FILE_LIMITS;
  const parsed = fileLimitsSchema.safeParse(given);
  if (parsed.success) return { ...FILE_LIMITS, ...parsed.data };
  io.err("desk: settings.json's import.fileLimits needs file and batch as whole numbers of bytes; using 20 MB a file and 2 GB an import");
  return FILE_LIMITS;
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
}

function memoriesText(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "memory" : "memories"}`;
}

function listSources(json: boolean, io: Io): number {
  const home = userHome();
  const rows = builtinReaders.map((reader) => {
    const found = reader.find(home, process.env);
    return { id: reader.id, name: reader.name, path: found?.path, chats: found?.count };
  });
  if (json) {
    io.out(JSON.stringify(rows));
    return 0;
  }
  for (const { id, name, path, chats } of rows) {
    const shown = path?.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
    const where = path === undefined ? `give its path: desk import ${id} PATH` : `${count(chats!, "chat")} · ${shown}`;
    io.out(`${id.padEnd(12)} ${name} · ${where}`);
  }
  return 0;
}

async function runSource(args: Extract<ImportArgs, { verb: "run" }>, home: string, json: boolean, io: Io): Promise<number> {
  const reader = builtinReaders.find((each) => each.id === args.source);
  if (!reader) {
    io.err(`desk: desk has no reader named ${args.source}; run \`desk import\` to see them`);
    return 2;
  }
  const path = args.path === undefined ? reader.find(userHome(), process.env)?.path : resolve(args.path);
  if (path === undefined) {
    io.err(`desk: desk found no ${reader.name} chats here; give their path: desk import ${reader.id} PATH`);
    return 1;
  }
  const write = args.dryRun !== true;
  const claim = write ? await claimHome(home, io) : undefined;
  if (typeof claim === "string") {
    io.err(`desk: ${claim}`);
    return 1;
  }

  const opened = write ? await openForWriting(home) : { db: openForChecking(home), node: "", clock: createClock() };
  try {
    const fileLimits = fileLimitsFrom(home, io);
    const job = startJob({ ...opened, home, slices: STOPPED_DESK }, { reader: reader.id, path, flagSecrets: args.flagSecrets, write, fileLimits });
    const { progress } = job;
    const tick = () => {
      if (progress.status === "writing") io.err(`${progress.written.toLocaleString("en-US")} of ${count(progress.messages, "message")}`);
    };
    const ticker = write && !json ? setInterval(tick, 1000) : undefined;
    // The sandbox's SIGINT listener exits at once, which would leave a zip's
    // unpacked copy, its secrets not yet replaced, in the temp folder. So
    // while the job runs, the first Ctrl-C cancels it instead: it stops
    // between slices and removes that folder. A second one exits at once.
    const exitAtOnce = process.listeners("SIGINT");
    const putBack = () => {
      process.off("SIGINT", cancelFirst);
      for (const listener of exitAtOnce) if (!process.listeners("SIGINT").includes(listener)) process.on("SIGINT", listener);
    };
    const cancelFirst = () => {
      job.cancel();
      putBack();
    };
    process.on("SIGINT", cancelFirst);
    for (const listener of exitAtOnce) process.off("SIGINT", listener);
    try {
      await job.done;
    } finally {
      putBack();
      clearInterval(ticker);
    }
    // Once at the end: the CLI's slices don't catch search up as they go.
    if (write) createSearchIndex(opened.db)?.catchUp();
    if (progress.status === "cancelled") {
      const written = progress.written === 0 ? "nothing was written" : `${progress.written.toLocaleString("en-US")} of ${count(progress.messages, "message")} were written; importing again finishes the rest`;
      io.err(`desk: cancelled; ${written}`);
      return 130;
    }
    if (progress.status === "failed") {
      io.err(`desk: ${plain(progress.error ?? "")}`);
      return 1;
    }
    if (json) {
      io.out(JSON.stringify(write ? { batch: job.batch, ...progress } : progress));
      return 0;
    }
    for (const line of report(progress, { write, flagSecrets: args.flagSecrets === true })) io.out(line);
    const given = args.path === undefined ? "" : ` ${path}`;
    io.out(write ? ending(progress, job.batch) : `Nothing was written. To import: desk import ${reader.id}${given}`);
    return 0;
  } finally {
    opened.db.close();
    claim?.stop(true);
  }
}

// Titles, ids and file names come from a source that may be another
// machine's, and a terminal acts on control characters: an escape sequence in
// a title could move the cursor and rewrite the report the owner decides on.
function plain(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// The same line and preview the Import screen shows (decision 9).
function report(progress: JobProgress, mode: { write: boolean; flagSecrets: boolean }): string[] {
  const { chats, secrets, files, problems, memories } = progress;
  const parts = [`${chats.new.toLocaleString("en-US")} new`];
  if (chats.same > 0) parts.push(`${chats.same.toLocaleString("en-US")} already here`);
  if (chats.grown > 0) parts.push(`${chats.grown.toLocaleString("en-US")} grew`);
  if (chats.changed > 0) parts.push(`${chats.changed.toLocaleString("en-US")} changed`);
  if (chats.unfinished > 0) parts.push(`${chats.unfinished.toLocaleString("en-US")} to finish`);
  parts.push(count(progress.messages, "message"));
  if (memories.new > 0) parts.push(`${memoriesText(memories.new)} new`);
  if (memories.same > 0) parts.push(`${memoriesText(memories.same)} already here`);
  const done = mode.flagSecrets ? "flagged" : "replaced";
  if (secrets.count > 0) parts.push(`${count(secrets.count, "secret")} ${mode.write ? done : `will be ${done}`}`);
  if (files.tooLarge > 0) parts.push(`${count(files.tooLarge, "file")} too large`);
  if (files.otherType > 0) parts.push(`${count(files.otherType, "file")} of a type desk doesn't keep`);
  if (files.missing > 0) parts.push(`${count(files.missing, "file")} missing`);
  if (files.outside > 0) parts.push(`${count(files.outside, "file")} outside the source`);
  parts.push(`about ${Math.ceil((progress.bytes + files.bytes) / 1e6).toLocaleString("en-US")} MB`);

  const lines = [parts.join(" · ")];
  if (secrets.count > 0) {
    const byKind = Object.entries(secrets.byKind).map(([kind, n]) => `${kind} ${n}`);
    lines.push(`Secrets: ${byKind.join(" · ")}`);
    for (const { chat, count: inChat } of secrets.byChat) lines.push(`  ${plain(chat)}: ${inChat}`);
    for (const { chat, message, kind, mask } of secrets.first) {
      const where = message === undefined ? "its title" : `item ${message + 1}`;
      lines.push(`  ${plain(chat)}, ${where}: ${kind} ${plain(mask)}`);
    }
    const unlisted = secrets.count - secrets.first.length;
    if (unlisted > 0) lines.push(`  and ${unlisted.toLocaleString("en-US")} more`);
  }
  if (problems.count > 0) {
    lines.push(`Problems: ${problems.count.toLocaleString("en-US")}`);
    for (const { file, line, problem } of problems.first) lines.push(`  ${plain(file)}${line === undefined ? "" : `:${line}`}: ${plain(problem)}`);
    const unlisted = problems.count - problems.first.length;
    if (unlisted > 0) lines.push(`  and ${unlisted.toLocaleString("en-US")} more`);
  }
  return lines;
}

function ending(progress: JobProgress, batch: string): string {
  const { chats, memories } = progress;
  const made = chats.new + chats.changed;
  const added = chats.grown + chats.unfinished;
  if (made + added + memories.new === 0) return "Nothing new to import.";
  // Undo finds a batch by the records it made, so messages added to a record
  // already here go with that record's own batch.
  if (made + memories.new === 0) return `Added to ${count(added, "chat")} already here. Undoing the import that made a chat hides what this added to it too.`;
  const what = [made > 0 ? count(made, "chat") : "", memories.new > 0 ? memoriesText(memories.new) : ""].filter(Boolean).join(" and ");
  const addedTo = added > 0 ? `, and added to ${count(added, "chat")} already here` : "";
  // An imported memory is unreviewed: chats find it only through recall (docs/spec/memory.md, decision 12).
  const unreviewed = memories.new > 0 ? " Chats see imported memories only through recall until you keep them in Settings → Memory." : "";
  return `Imported ${what}${addedTo}. To undo: desk import undo ${batch}${unreviewed}`;
}

type BatchThread = { thread: string; hidden: number | null };

// Undo writes import.hidden on each record the batch made (decision 5), and
// forgets the memories it saved; restore writes it back to false, and brings
// them back. Nothing is deleted.
async function hideBatch(batch: string, hidden: boolean, home: string, json: boolean, io: Io): Promise<number> {
  if (!existsSync(join(home, "desk.db"))) {
    io.err(`desk: no import batch ${batch} in ${home}`);
    return 1;
  }
  const claim = await claimHome(home, io);
  if (typeof claim === "string") {
    io.err(`desk: ${claim}`);
    return 1;
  }
  const { db, node, clock } = await openForWriting(home);
  try {
    const sql = `SELECT t.id AS thread,
        (SELECT json_extract(h.raw, '$.data.hidden') FROM events h WHERE h.type = 'import.hidden' AND h.thread = t.id ORDER BY h.cursor DESC LIMIT 1) AS hidden
      FROM threads t JOIN events e ON e.type = 'thread.created' AND e.thread = t.id
      WHERE t.kind = 'imported' AND json_extract(e.raw, '$.data.imported.batch') = ?`;
    const threads = db.query<BatchThread, [string]>(sql).all(batch);
    const changing = threads.filter((row) => (row.hidden === 1) !== hidden);
    const writeAll = db.transaction(() => {
      for (const { thread } of changing) appendEvent(db, node, clock, { thread, type: "import.hidden", data: { batch, hidden } });
      return hideBatchMemories(db, { node, clock }, batch, hidden);
    });
    const memories = writeAll.immediate();
    if (threads.length === 0 && memories.total === 0) {
      io.err(`desk: no import batch ${batch} in ${home}`);
      return 1;
    }
    if (json) {
      io.out(JSON.stringify({ batch, hidden, chats: changing.length, memories: memories.changed, full: memories.full, reason: memories.reason }));
      return 0;
    }
    if (threads.length > 0) {
      if (changing.length === 0) io.out(`The chats of batch ${batch} are already ${hidden ? "hidden" : "shown"}.`);
      else if (hidden) io.out(`Hid ${count(changing.length, "chat")} of batch ${batch}. To show them again: desk import restore ${batch}`);
      else io.out(`Showed ${count(changing.length, "chat")} of batch ${batch} again.`);
    }
    if (memories.total === 0) return 0;
    const isUnchanged = memories.changed === 0 && memories.full === 0;
    if (isUnchanged) io.out(`The memories of batch ${batch} are already ${hidden ? "forgotten" : "back"}.`);
    else if (hidden) io.out(`Forgot ${memoriesText(memories.changed)} of batch ${batch}. To bring them back: desk import restore ${batch}`);
    else if (memories.changed > 0) io.out(`Brought back ${memoriesText(memories.changed)} of batch ${batch}.`);
    // A full scope is the store's cap: say so, or the owner reads them as back.
    if (memories.full > 0) io.out(`${memoriesText(memories.full)} of batch ${batch} ${memories.full === 1 ? "stays" : "stay"} forgotten: ${memories.reason}`);
    return 0;
  } finally {
    db.close();
    claim?.stop(true);
  }
}
