// Downloads to the owner's computer (#116): a whole chat as Markdown, one code
// block of a reply, and a file in the chat's folder. Whatever the model or a
// tool wrote leaves only as an attachment of an inert type, with nosniff
// (withSecurityHeaders), so the browser saves it and never shows it as a page
// (invariant 6). A file is read only inside the chat's folder, through the
// file tools' own check, so a hidden path, a .env file and a link out of the
// folder are refused here just as they are to the model.
import type { Database } from "bun:sqlite";
import { basename } from "node:path";
import { z } from "zod";
import { branchView } from "../branches/view.ts";
import { chatFileName, chatMarkdown } from "../downloads/chat-markdown.ts";
import { codeBlockOf, codeFileName } from "../downloads/code-blocks.ts";
import { replyText } from "../llm/content.ts";
import { threadOrder } from "../loop/order.ts";
import { envFilesReadable } from "../permissions/rules.ts";
import { threadEvents, threadWorkspace } from "../store/events.ts";
import { insideWorkspace, OutsideWorkspaceError, readCheckedFile } from "../tools/paths.ts";
import type { EventData } from "../types.ts";
import type { Guard } from "./guard.ts";
import { badRequest, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
export type DownloadRouteDeps = { db: Database; guard: Guard; permissionsFile: string };

// What the file tools read whole is far smaller; this only keeps one request
// from holding a huge file in memory.
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

const codeQuery = z.object({ event: z.string().min(1).max(200), block: z.coerce.number().int().min(0) });
// No path a system can open holds a NUL, and Bun throws on one.
const fileQuery = z.object({ path: z.string().min(1).max(4096).refine((path) => !path.includes("\0"), "A path can't hold a NUL character.") });

// RFC 5987 form: the name comes from the model or a tool, so it is
// percent-encoded and can't break out of the header. Made well formed first,
// or a lone surrogate would make encodeURIComponent throw.
function attachment(body: BodyInit, name: string): Response {
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const headers = { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encoded}` };
  return new Response(body, { headers });
}

// Every failed read is answered, never thrown: a thrown error skips
// withSecurityHeaders and reaches the browser as Bun's own error page. A path
// through a file (an old diff's folder that is now a file) is as gone as a
// missing one.
function readRefusal(err: unknown, path: string): Response {
  if (err instanceof OutsideWorkspaceError) return new Response(err.message, { status: 403 });
  const code = (err as NodeJS.ErrnoException).code;
  const isGone = code === "ENOENT" || code === "ENOTDIR";
  if (isGone) return new Response(`${path} doesn't exist in this chat's folder any more.`, { status: 404 });
  const isLocked = code === "EACCES" || code === "EPERM";
  if (isLocked) return new Response(`desk isn't allowed to read ${path}.`, { status: 403 });
  return new Response(`desk couldn't read ${path}: ${code ?? String(err)}`, { status: 500 });
}

export function createDownloadRoutes(deps: DownloadRouteDeps) {
  const { db } = deps;
  const findThread = db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?");
  const noThread = () => new Response("No such thread", { status: 404 });
  // A branch's view, so it holds what the branch inherited.
  const viewOf = (thread: string) => threadOrder(branchView((id) => threadEvents(db, id), thread));

  function getChat(req: Request & { params: { id: string } }): Response {
    const row = findThread.get(req.params.id);
    if (!row) return noThread();
    const titleOf = (thread: string) => findThread.get(thread)?.title;
    return attachment(chatMarkdown(row.title, viewOf(req.params.id), titleOf), chatFileName(row.title));
  }

  function getCode(req: Request & { params: { id: string } }): Response {
    if (!findThread.get(req.params.id)) return noThread();
    const query = codeQuery.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return badRequest(z.prettifyError(query.error));
    const reply = viewOf(req.params.id).find((event) => event.id === query.data.event);
    if (reply?.type !== "msg.assistant") return new Response("No such reply in this chat", { status: 404 });
    const text = replyText((reply.data as EventData["msg.assistant"]).content, "\n\n");
    const code = codeBlockOf(text, query.data.block);
    if (!code) return new Response("No such code block in this reply", { status: 404 });
    return attachment(code.text, codeFileName(code.lang));
  }

  function getFile(req: Request & { params: { id: string } }): Response {
    if (!findThread.get(req.params.id)) return noThread();
    const query = fileQuery.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return badRequest(z.prettifyError(query.error));
    const workspace = threadWorkspace(db, req.params.id);
    if (!workspace) return new Response("This chat has no folder to read files from.", { status: 404 });
    let bytes: Buffer | undefined;
    try {
      const path = insideWorkspace(workspace, query.data.path, "read", envFilesReadable(deps.permissionsFile, workspace));
      bytes = readCheckedFile(path, MAX_DOWNLOAD_BYTES);
    } catch (err) {
      return readRefusal(err, query.data.path);
    }
    if (!bytes) return new Response(`${query.data.path} isn't a file of at most 64 MB.`, { status: 409 });
    return attachment(new Uint8Array(bytes), basename(query.data.path));
  }

  function guarded<R extends Request>(handler: (req: R) => Response) {
    return (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? handler(req));
  }

  return {
    "/api/threads/:id/download": { GET: guarded(getChat) },
    "/api/threads/:id/download/code": { GET: guarded(getCode) },
    "/api/threads/:id/download/file": { GET: guarded(getFile) },
  };
}
