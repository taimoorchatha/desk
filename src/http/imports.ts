// Settings, Import's routes (docs/spec/import.md, decision 9): the sources
// desk finds, a check or an import run as a job, its progress, and cancel;
// then the records, their messages a page at a time, undo and restore, the
// files they keep, and continuing one in a new chat. The readers, the job,
// the writer and continuing live in src/import/; this file only checks what
// the browser asks for.
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { userHome } from "../config.ts";
import { getContinueEstimate, postContinue } from "../import/continue.ts";
import { keyOf, readParents } from "../import/existing.ts";
import { FILE_LIMITS, type FileLimits, KEPT_TYPES } from "../import/files.ts";
import { startJob, type Job } from "../import/job.ts";
import { builtinReaders } from "../import/readers/index.ts";
import { hideBatchMemories } from "../memory/transfer.ts";
import { createSearchIndex } from "../search/index.ts";
import { readSettings } from "../settings/file.ts";
import { appendEvent } from "../store/events.ts";
import type { EventData, StoredEvent } from "../types.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };

// Strict, so a field desk doesn't act on, such as `since`, is refused rather
// than quietly ignored: an import the owner narrowed must not bring in everything.
const jobBody = z.strictObject({
  source: z.string().min(1).max(100),
  path: z.string().min(1).max(4096).optional(),
  flagSecrets: z.boolean().optional(),
});

const fileLimitsSchema = z.object({ file: z.number().int().positive(), batch: z.number().int().positive() }).partial();

const hideBody = z.object({ hidden: z.boolean() });

const PAGE = 200;
const pageQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  // Set, the page is the messages just before this cursor instead, so a search
  // hit can load the messages above it.
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE).default(PAGE),
  // The last message a chat that continues the record in place carried
  // (continues.through): the page says its cursor, so that chat can tell the
  // messages a later import added, which it never saw.
  through: z.string().min(1).max(200).optional(),
});

// event: the id of the import.message that holds the file. Its type is read
// from that one row, by the unique index, so a file costs the same however
// large its record is.
const fileQuery = z.object({ event: z.string().min(1).max(200) });
const SHA256 = /^[0-9a-f]{64}$/;
// Shown in the page; every other kept type is a download. An SVG can carry
// script, so it is never shown as an image (decision 8, invariant 6).
const INLINE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

// Undo and restore write in the import's own slice size, yielding between.
const HIDE_SLICE = 300;

export type ImportedRecordView = {
  thread: string;
  title: string;
  source: string;
  id: string;
  batch: string;
  model: string;
  createdAt?: string;
  updatedAt?: string;
  cwd?: string;
  importedAt: string; // ISO, when its last import finished
  messages: number;
  hidden: boolean;
  archived: boolean;
  parent?: string; // the thread of the record it sits under, when desk has it
};

// Finished jobs kept for the screen to read; older ones are forgotten.
const KEPT_JOBS = 20;

type JobEntry = { job: Job; source: string; write: boolean };

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  const leaves = fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot);
  return !leaves;
}

function isFinished(entry: JobEntry): boolean {
  const { status } = entry.job.progress;
  return status === "done" || status === "cancelled" || status === "failed";
}

export function createImportRoutes(deps: HttpDeps) {
  // desk's data folder: where settings.json is, so a test's temp home is used
  // as desk's own is, and imported files sit beside the log they belong to.
  const home = dirname(settingsFile(deps));
  const search = createSearchIndex(deps.db);
  const jobs = new Map<string, JobEntry>();
  // Batches an undo or restore is writing. Each reads once which records to
  // change, then writes in slices with yields between, so a second request
  // for the same batch would work from a half-written state.
  const hiding = new Set<string>();

  // settings.json's import.fileLimits (decision 8). The settings schema
  // doesn't name it, so it is checked here, where it is read; a bad value
  // falls back to the defaults, as the CLI does.
  function fileLimits(): FileLimits {
    const { settings } = readSettings(settingsFile(deps));
    const given = (settings as { import?: { fileLimits?: unknown } }).import?.fileLimits;
    const parsed = fileLimitsSchema.safeParse(given ?? {});
    return parsed.success ? { ...FILE_LIMITS, ...parsed.data } : FILE_LIMITS;
  }

  // The path a job reads, or why it can't: the reader's own place when the
  // owner gave none. desk's data folder is never a source (decision 9).
  function sourcePath(reader: (typeof builtinReaders)[number], given: string | undefined): string | Response {
    const isHomeRelative = given === "~" || given?.startsWith("~/");
    const expanded = isHomeRelative ? join(userHome(), given!.slice(1)) : given;
    if (expanded !== undefined && !isAbsolute(expanded)) return badRequest("Give the full path, starting with / or ~/.");
    const path = expanded ?? reader.find(userHome(), process.env)?.path;
    if (path === undefined) return badRequest(`desk found no ${reader.name} chats here; give their path.`);
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      return badRequest(`desk can't find ${path}.`);
    }
    if (isInside(realpathSync(home), real)) return badRequest("That path is inside desk's own data folder, which can't be imported.");
    return real;
  }

  // Forgets the oldest finished jobs past KEPT_JOBS; a running one is kept.
  function remember(id: string, entry: JobEntry): void {
    jobs.set(id, entry);
    for (const [oldId, old] of jobs) {
      if (jobs.size <= KEPT_JOBS) return;
      if (isFinished(old)) jobs.delete(oldId);
    }
  }

  function getSources(): Response {
    const rows = builtinReaders.map((reader) => {
      const found = reader.find(userHome(), process.env);
      return { id: reader.id, name: reader.name, confidence: reader.confidence, path: found?.path, chats: found?.count };
    });
    return Response.json(rows);
  }

  // A check writes nothing; an import writes in slices, smaller while a reply
  // streams, and catches search up after each (decision 6).
  async function postJob(req: Request, write: boolean): Promise<Response> {
    const body = await readBody(req, jobBody);
    if (typeof body === "string") return badRequest(body);
    const reader = builtinReaders.find((each) => each.id === body.source);
    if (!reader) return badRequest(`desk has no reader named ${body.source}.`);
    const path = sourcePath(reader, body.path);
    if (path instanceof Response) return path;
    const isWriting = [...jobs.values()].some((entry) => entry.write && !isFinished(entry));
    if (write && isWriting) return new Response("Another import is running; wait for it to finish, or cancel it.", { status: 409 });

    const jobDeps = { ...deps, home, search, replyRunning: () => deps.replies.snapshots().length > 0 };
    const job = startJob(jobDeps, { reader: reader.id, path, flagSecrets: body.flagSecrets, write, fileLimits: fileLimits() });
    remember(job.batch, { job, source: reader.id, write });
    return Response.json({ id: job.batch });
  }

  function getJob(req: Request & { params: { id: string } }): Response {
    const entry = jobs.get(req.params.id);
    if (!entry) return new Response("No such import job", { status: 404 });
    return Response.json({ id: req.params.id, source: entry.source, write: entry.write, progress: entry.job.progress });
  }

  // Stops between slices; answers once the job has stopped, with where it got to.
  async function postCancel(req: Request & { params: { id: string } }): Promise<Response> {
    const entry = jobs.get(req.params.id);
    if (!entry) return new Response("No such import job", { status: 404 });
    entry.job.cancel();
    await entry.job.done;
    return Response.json({ id: req.params.id, source: entry.source, write: entry.write, progress: entry.job.progress });
  }

  // Finished records only: one without an import.complete is still being
  // written, or was cut off, and the next run finishes it (decision 5).
  // Read by type, as existing.ts reads them: never the records' messages.
  function getRecords(): Response {
    type Row = { thread: string; title: string; archived: number; model: string; imported: string };
    const rows = deps.db
      .query<Row, []>(
        `SELECT t.id AS thread, t.title, t.archived, json_extract(e.raw, '$.data.model') AS model, json_extract(e.raw, '$.data.imported') AS imported
         FROM threads t JOIN events e ON e.type = 'thread.created' AND e.thread = t.id WHERE t.kind = 'imported'`,
      )
      .all();
    const completes = new Map<string, { messages: number; at: string }>();
    const completeSql = "SELECT thread, json_extract(raw, '$.data.messages') AS messages, json_extract(raw, '$.at') AS at FROM events WHERE type = 'import.complete' ORDER BY cursor";
    for (const row of deps.db.query<{ thread: string; messages: number; at: string }, []>(completeSql).all()) completes.set(row.thread, row);
    const hidden = new Map<string, boolean>();
    const hiddenSql = "SELECT thread, json_extract(raw, '$.data.hidden') AS hidden FROM events WHERE type = 'import.hidden' ORDER BY cursor";
    for (const row of deps.db.query<{ thread: string; hidden: number }, []>(hiddenSql).all()) hidden.set(row.thread, row.hidden === 1);

    const parents = readParents(deps.db);
    // A parent is named by its id in the source; the newest record of that key is the one shown.
    const byKey = new Map<string, string>();
    const records: ImportedRecordView[] = [];
    for (const row of rows) {
      const complete = completes.get(row.thread);
      if (!complete) continue;
      const imported = JSON.parse(row.imported) as NonNullable<EventData["thread.created"]["imported"]>;
      const { source, id, batch, createdAt, updatedAt, cwd } = imported;
      const importedAt = new Date(Number(complete.at.slice(0, 13))).toISOString();
      const isHidden = hidden.get(row.thread) === true;
      const isArchived = row.archived === 1;
      records.push({ thread: row.thread, title: row.title, source, id, batch, model: row.model, createdAt, updatedAt, cwd, importedAt, messages: complete.messages, hidden: isHidden, archived: isArchived });
      if (!isHidden) byKey.set(keyOf(source, id), row.thread);
    }
    for (const record of records) {
      const parentId = parents.get(record.thread);
      const parent = parentId === undefined ? undefined : byKey.get(keyOf(record.source, parentId));
      if (parent !== undefined && parent !== record.thread) record.parent = parent;
    }
    // Newest first by the chat's own dates; one with none goes by its import.
    const dateOf = (record: ImportedRecordView) => Date.parse(record.updatedAt ?? record.createdAt ?? record.importedAt) || 0;
    records.sort((a, b) => dateOf(b) - dateOf(a));
    return Response.json({ records });
  }

  function isRecord(thread: string): boolean {
    const row = deps.db.query<{ kind: string | null }, [string]>("SELECT kind FROM threads WHERE id = ?").get(thread);
    return row?.kind === "imported";
  }

  // A record's messages are cold: never on the live socket, so the record
  // view loads them here as it scrolls (decision 6). after: the cursor of the
  // last one the page has; a grown record's new messages come after it.
  // before: the cursor of the first one the page has, with `previous` the
  // cursor to ask before next. Both pages are oldest first.
  function getMessages(req: Request & { params: { thread: string } }): Response {
    const { thread } = req.params;
    if (!isRecord(thread)) return new Response("No such imported chat", { status: 404 });
    const query = pageQuery.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return badRequest(z.prettifyError(query.error));
    const { after, before, limit, through } = query.data;
    type Row = { cursor: number; raw: string };
    const asMessage = (row: Row): StoredEvent => ({ ...(JSON.parse(row.raw) as StoredEvent), cursor: row.cursor });
    // Read by the unique id, so it costs the same however large the record is.
    const throughSql = "SELECT cursor FROM events WHERE id = ? AND thread = ? AND type = 'import.message'";
    const throughAt = through === undefined ? undefined : (deps.db.query<{ cursor: number }, [string, string]>(throughSql).get(through, thread)?.cursor ?? null);
    if (before !== undefined) {
      const sql = "SELECT cursor, raw FROM events WHERE type = 'import.message' AND thread = ? AND cursor < ? ORDER BY cursor DESC LIMIT ?";
      const rows = deps.db.query<Row, [string, number, number]>(sql).all(thread, before, limit);
      const messages = rows.reverse().map(asMessage);
      const hasEarlier = messages.length === limit;
      return Response.json({ messages, previous: hasEarlier ? messages[0]!.cursor : null, through: throughAt });
    }
    const sql = "SELECT cursor, raw FROM events WHERE type = 'import.message' AND thread = ? AND cursor > ? ORDER BY cursor LIMIT ?";
    const rows = deps.db.query<Row, [string, number, number]>(sql).all(thread, after, limit);
    const messages = rows.map(asMessage);
    const isFull = messages.length === limit;
    return Response.json({ messages, next: isFull ? messages.at(-1)!.cursor : null, through: throughAt });
  }

  // Undo (hidden: true) or restore a batch: one import.hidden on each record
  // whose state changes. Nothing is deleted (decision 5).
  async function postHide(req: Request & { params: { batch: string } }): Promise<Response> {
    const body = await readBody(req, hideBody);
    if (typeof body === "string") return badRequest(body);
    const { batch } = req.params;
    if (hiding.has(batch)) return new Response("This batch is still being undone or restored; wait for it to finish.", { status: 409 });
    hiding.add(batch);
    try {
      return await hideBatch(batch, body.hidden);
    } finally {
      hiding.delete(batch);
    }
  }

  async function hideBatch(batch: string, hidden: boolean): Promise<Response> {
    // Records it writes after the undo would come in shown.
    const job = jobs.get(batch);
    const isImporting = job !== undefined && job.write && !isFinished(job);
    if (isImporting) return new Response("This import is still running; cancel it first, then undo it.", { status: 409 });
    const sql = `SELECT t.id AS thread,
        (SELECT json_extract(h.raw, '$.data.hidden') FROM events h WHERE h.type = 'import.hidden' AND h.thread = t.id ORDER BY h.cursor DESC LIMIT 1) AS hidden
      FROM threads t JOIN events e ON e.type = 'thread.created' AND e.thread = t.id
      WHERE t.kind = 'imported' AND json_extract(e.raw, '$.data.imported.batch') = ?`;
    const threads = deps.db.query<{ thread: string; hidden: number | null }, [string]>(sql).all(batch);
    // The memories a desk-import file brought in are forgotten with its chats (docs/spec/memory.md, decision 12).
    const memories = deps.db.transaction(() => hideBatchMemories(deps.db, deps, batch, hidden)).immediate();
    if (threads.length === 0 && memories.total === 0) return new Response("No such import batch", { status: 404 });
    const changing = threads.filter((row) => (row.hidden === 1) !== hidden);
    for (let start = 0; start < changing.length; start += HIDE_SLICE) {
      const slice = changing.slice(start, start + HIDE_SLICE);
      const writeSlice = deps.db.transaction(() =>
        slice.map(({ thread }) => appendEvent(deps.db, deps.node, deps.clock, { thread, type: "import.hidden", data: { batch, hidden } })),
      );
      for (const event of writeSlice.immediate()) deps.bus.publish({ type: "event", event });
      await new Promise((resolve) => setImmediate(resolve));
    }
    // full: memories a full scope kept forgotten, and reason the store's words for it.
    return Response.json({ batch, hidden, chats: changing.length, memories: memories.changed, full: memories.full, reason: memories.reason });
  }

  // Served only as a type the record itself names for this file, and only
  // one desk keeps, with nosniff (withSecurityHeaders): never as whatever
  // the bytes look like. Anything but a plain image is a download.
  function getFile(req: Request & { params: { sha256: string } }): Response {
    const { sha256 } = req.params;
    if (!SHA256.test(sha256)) return badRequest("Not a file's sha256.");
    const query = fileQuery.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return badRequest(z.prettifyError(query.error));
    const notFound = new Response("No such file in this chat", { status: 404 });
    const sql = "SELECT thread, type, raw FROM events WHERE id = ?";
    const row = deps.db.query<{ thread: string; type: string; raw: string }, [string]>(sql).get(query.data.event);
    const isImportedMessage = row !== null && row.type === "import.message" && isRecord(row.thread);
    if (!isImportedMessage) return notFound;

    const { files } = (JSON.parse(row.raw) as { data: EventData["import.message"] }).data;
    const entry = files?.find((file) => file.sha256 === sha256);
    const type = KEPT_TYPES.find((kept) => kept === entry?.mime);
    const path = join(home, "imports", "files", sha256);
    if (!entry || !type || !existsSync(path)) return notFound;

    const headers: Record<string, string> = { "Content-Type": type };
    if (!INLINE_TYPES.includes(type)) {
      // RFC 5987 form: the name came from another program's transcript, so
      // it is percent-encoded and can't break out of the header. Made well
      // formed first: a name cut through an emoji, or a source's lone
      // surrogate, would make encodeURIComponent throw.
      const name = encodeURIComponent(entry.name.toWellFormed()).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
      headers["Content-Disposition"] = `attachment; filename*=UTF-8''${name}`;
    }
    return new Response(Bun.file(path), { headers });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/imports/sources": { GET: guarded(getSources) },
    "/api/imports/check": { POST: guarded((req) => postJob(req, false)) },
    "/api/imports/start": { POST: guarded((req) => postJob(req, true)) },
    "/api/imports/jobs/:id": { GET: guarded(getJob) },
    "/api/imports/jobs/:id/cancel": { POST: guarded(postCancel) },
    "/api/imports/records": { GET: guarded(getRecords) },
    "/api/imports/records/:thread/messages": { GET: guarded(getMessages) },
    "/api/imports/records/:thread/continue": {
      GET: guarded((req: Request & { params: { thread: string } }) => getContinueEstimate(deps, req.params.thread, req)),
      POST: guarded((req: Request & { params: { thread: string } }) => postContinue(deps, req.params.thread, req)),
    },
    "/api/imports/batches/:batch/hide": { POST: guarded(postHide) },
    "/api/imports/files/:sha256": { GET: guarded(getFile) },
  };
}
