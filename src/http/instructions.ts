// The owner's routes for project instructions (docs/spec/memory.md, "Routes"):
// what a new chat in a folder would load, one file's text to review, approving
// a file's exact content, and a chat's header line with its Reload. Only these
// guarded routes write trust.json, so no tool, command or model can approve.
import { dirname, relative } from "node:path";
import { z } from "zod";
import { branchView } from "../branches/view.ts";
import { composeInstructions, isInstructionsOff, type Survey, surveyInstructions, trustFilePath } from "../instructions/section.ts";
import { readSettings } from "../settings/file.ts";
import { appendEvent, threadEvents, threadWorkspace } from "../store/events.ts";
import { approveFile } from "../trust/file.ts";
import type { EventData, InstructionRef, StoredEvent } from "../types.ts";
import { checkFolder } from "../workspace/folder.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults, settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };
type ThreadRequest = Request & { params: { id: string } };

// The package's own field on msg.system: what Reload loaded, so the header
// compares against it rather than thread.created's list.
type ReloadNote = EventData["msg.system"] & { instructions: InstructionRef[] };

const approveBody = z.object({ workspace: z.string().min(1), path: z.string().min(1), hash: z.string().regex(/^[0-9a-f]{64}$/) });

function reloadText(text: string): string {
  if (text === "") return "The owner reloaded the project instructions. From here on, there are none.";
  return `The owner reloaded the project instructions. From here on, they are:\n\n${text}`;
}

export function createInstructionsRoutes(deps: HttpDeps) {
  const dataDir = () => dirname(settingsFile(deps));
  const isOff = () => isInstructionsOff(readSettings(settingsFile(deps)).settings);

  function survey(workspace: string | null): Survey | Response {
    const checked = checkFolder(workspace ?? newThreadDefaults(deps).workspace);
    if ("problem" in checked) return badRequest(checked.problem);
    return surveyInstructions(checked.folder, dataDir());
  }

  function getInstructions(req: Request): Response {
    const found = survey(new URL(req.url).searchParams.get("workspace"));
    if (found instanceof Response) return found;
    if (isOff()) return Response.json({ workspace: found.workspace, folder: found.stop, off: true, owner: null, files: [], skipped: [] });
    const files = found.files.map(({ path, label, hash, state, text }) => ({ path, label, hash, state, bytes: Buffer.byteLength(text) }));
    const owner = found.owner ? { bytes: Buffer.byteLength(found.owner.text) } : null;
    return Response.json({ workspace: found.workspace, folder: found.stop, owner, files, skipped: found.skipped });
  }

  // Only a file the walk finds now, so this never reads an arbitrary path.
  function getFile(req: Request): Response {
    const params = new URL(req.url).searchParams;
    const found = survey(params.get("workspace"));
    if (found instanceof Response) return found;
    const file = found.files.find((candidate) => candidate.path === params.get("path"));
    if (!file) return new Response("No such instruction file in this folder", { status: 404 });
    return Response.json({ label: file.label, hash: file.hash, state: file.state, text: file.text });
  }

  // The hash is what the owner reviewed: a file changed since is refused, so
  // the owner never approves text they didn't see.
  async function postApprove(req: Request): Promise<Response> {
    const body = await readBody(req, approveBody);
    if (typeof body === "string") return badRequest(body);
    const found = survey(body.workspace);
    if (found instanceof Response) return found;
    const file = found.files.find((candidate) => candidate.path === body.path);
    if (!file) return new Response("No such instruction file in this folder", { status: 404 });
    if (file.hash !== body.hash) return new Response(`${file.label} changed since you reviewed it; review it again`, { status: 409 });
    try {
      approveFile(trustFilePath(dataDir()), found.stop, file.key, file.hash);
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    return Response.json({ ok: true });
  }

  const createdOf = (events: StoredEvent[]) => events.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;

  // The latest Reload's list, else thread.created's. Read when the header
  // opens, never on the request path. off: the owner started it without.
  function pinnedRefs(thread: string): { refs: InstructionRef[]; off: boolean } {
    const view = branchView((id) => threadEvents(deps.db, id), thread);
    let created = createdOf(view);
    // A fork copies its chat root's system prompt, so it holds the root's instructions.
    if (created?.branch) created = createdOf(threadEvents(deps.db, created.branch.chat));
    const off = created?.instructions?.length === 0;
    const reload = view.findLast((event) => event.type === "msg.system" && "instructions" in (event.data as object));
    if (reload) return { refs: (reload.data as ReloadNote).instructions, off };
    return { refs: created?.instructions ?? [], off };
  }

  // A folder that went away has no files now.
  function surveyNow(workspace: string): Survey | undefined {
    try {
      return surveyInstructions(workspace, dataDir());
    } catch {
      return undefined;
    }
  }

  // Each pinned file, and whether Reload would load something else for it
  // now (changed, gone, or approved since), and whether it needs Review first.
  function getThreadInstructions(req: ThreadRequest): Response {
    const workspace = threadWorkspace(deps.db, req.params.id);
    if (!workspace) return new Response("No such thread, or it has no folder", { status: 404 });
    const { refs, off } = pinnedRefs(req.params.id);
    const now = surveyNow(workspace);
    const ownerNow = now?.owner ? [{ ...now.owner, state: "approved" as const }] : [];
    const filesNow = new Map([...ownerNow, ...(now?.files ?? [])].map((file) => [file.path, file]));
    const files = refs.map((ref) => {
      const current = filesNow.get(ref.path);
      const label = ref.source === "owner" ? "your AGENTS.md" : relative(workspace, ref.path);
      const isApprovedSince = ref.state === "not approved" && current?.state === "approved";
      const changed = ref.state !== "skipped" && (current?.hash !== ref.hash || isApprovedSince);
      const review = current !== undefined && current.state !== "approved";
      return { path: ref.path, label, state: ref.state, reason: ref.reason, changed, review };
    });
    return Response.json({ workspace, off, files });
  }

  // Only while idle, so the note lands after everything already sent.
  function postReload(req: ThreadRequest): Response {
    const thread = req.params.id;
    const workspace = threadWorkspace(deps.db, thread);
    if (!workspace) return new Response("No such thread, or it has no folder", { status: 404 });
    if (deps.replies.isRunning(thread)) return new Response("Wait for the reply to end before reloading its instructions", { status: 409 });
    const now = surveyNow(workspace);
    if (!now) return new Response(`${workspace} can't be read`, { status: 409 });
    const { text, refs } = isOff() ? { text: "", refs: [] } : composeInstructions(now);
    // A double click, a retried POST or a stale tab would add another full
    // copy of the text to a history that can't be edited.
    const pinned = pinnedRefs(thread).refs;
    const isSame = (ref: InstructionRef, i: number) => ref.path === pinned[i]?.path && ref.hash === pinned[i].hash && ref.state === pinned[i].state;
    const isUnchanged = refs.length === pinned.length && refs.every(isSame);
    if (isUnchanged) return Response.json({ ok: true });
    const data: ReloadNote = { text: reloadText(text), shown: true, instructions: refs };
    const event = appendEvent(deps.db, deps.node, deps.clock, { thread, type: "msg.system", data });
    deps.bus.publish({ type: "event", event });
    return Response.json({ ok: true });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/instructions": { GET: guarded(getInstructions) },
    "/api/instructions/file": { GET: guarded(getFile) },
    "/api/instructions/approve": { POST: guarded(postApprove) },
    "/api/threads/:id/instructions": { GET: guarded(getThreadInstructions) },
    "/api/threads/:id/instructions/reload": { POST: guarded(postReload) },
  };
}
