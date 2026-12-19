// Settings, Import's routes (docs/spec/import.md, decision 9): the sources
// desk finds, a check or an import run as a job, its progress, and cancel.
// The readers, the job and the writer live in src/import/; this file only
// checks what the browser asks for and hands it to them.
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { userHome } from "../config.ts";
import { FILE_LIMITS, type FileLimits } from "../import/files.ts";
import { startJob, type Job } from "../import/job.ts";
import { builtinReaders } from "../import/readers/index.ts";
import { createSearchIndex } from "../search/index.ts";
import { readSettings } from "../settings/file.ts";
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

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/imports/sources": { GET: guarded(getSources) },
    "/api/imports/check": { POST: guarded((req) => postJob(req, false)) },
    "/api/imports/start": { POST: guarded((req) => postJob(req, true)) },
    "/api/imports/jobs/:id": { GET: guarded(getJob) },
    "/api/imports/jobs/:id/cancel": { POST: guarded(postCancel) },
  };
}
