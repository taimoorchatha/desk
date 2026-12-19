// Settings, Connectors, through the browser (docs/spec/connectors.md, decision
// 10, package CNK): list the servers, add and remove one, list its tools
// again, turn tools on and off, accept a changed tool, and turn a connector
// off or on in one chat. Every route passes the full guard, and no answer
// holds a token, a secret or a client id. Servers live in settings.json and
// change through its versioned writer; secrets go to credentials.json.
import { z } from "zod";
import { config } from "../config.ts";
import { type Connectors, createConnectors, editServers, NOTION_URL, notionFake, toggledOff, useConnectors } from "../connectors/index.ts";
import { type ConnectorServer, connectorId, readSettings } from "../settings/file.ts";
import { appendEvent, eventsOfTypes } from "../store/events.ts";
import type { EventData } from "../types.ts";
import { type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };
type IdRequest = Request & { params: { id: string } };

const name = z.string().trim().min(1).max(100);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,199}$/, "a variable name");
const fewKeys = (most: number) => (record: Record<string, unknown>) => Object.keys(record).length <= most;

// "Connect Notion": the preset. A remote server's URL, with a pasted token if
// it has one. A local server's command, its plain env, and its secret env,
// whose values go to credentials.json and only their names to settings.json.
const addBody = z.union([
  z.strictObject({ preset: z.literal("notion") }),
  z.strictObject({ kind: z.literal("remote"), id: connectorId, name, url: z.url({ protocol: /^https?$/ }).max(2000), bearer: z.string().min(1).max(10_000).optional() }),
  z.strictObject({
    kind: z.literal("local"),
    id: connectorId,
    name,
    command: z.array(z.string().min(1).max(4000)).min(1).max(100),
    env: z.record(envName, z.string().max(4000)).refine(fewKeys(100), "at most 100 variables").optional(),
    secretEnv: z.record(envName, z.string().min(1).max(10_000)).refine(fewKeys(100), "at most 100 variables").optional(),
  }),
]);
const toolsBody = z.strictObject({ tools: z.record(z.string().min(1).max(500), z.boolean()).refine(fewKeys(1000), "at most 1000 tools") });
// Each tool with the textHash of the text the owner was shown.
const acceptBody = z.strictObject({
  tools: z
    .record(z.string().min(1).max(500), z.string().regex(/^[0-9a-f]{64}$/))
    .refine((tools) => Object.keys(tools).length > 0, "at least one tool")
    .refine(fewKeys(1000), "at most 1000 tools"),
});
const onBody = z.strictObject({ on: z.boolean() });
const toggleBody = z.strictObject({ id: connectorId, on: z.boolean() });

function text(body: string, status: number): Response {
  return new Response(body, { status });
}

// What a new server's entry holds, and the secrets that go beside it.
function newServer(body: z.infer<typeof addBody>): { server: ConnectorServer; bearer?: string; secretEnv?: Record<string, string> } {
  if ("preset" in body) return { server: { id: "notion", name: "Notion", kind: "remote", url: notionFake(config.dev) ?? NOTION_URL, on: true } };
  if (body.kind === "remote") return { server: { id: body.id, name: body.name, kind: "remote", url: body.url, on: true }, bearer: body.bearer };
  const server: ConnectorServer = { id: body.id, name: body.name, kind: "local", command: body.command, on: true };
  if (body.env) server.env = body.env;
  if (body.secretEnv) server.secretEnv = Object.keys(body.secretEnv);
  return { server, secretEnv: body.secretEnv };
}

export function createConnectorRoutes(deps: HttpDeps) {
  const { db } = deps;
  const file = settingsFile(deps);
  const manager: Connectors = createConnectors({ db, settingsFile: file, deskPort: config.port, dev: config.dev });
  // The tool source reads the running desk's manager; it lists every server that is on.
  useConnectors(manager);
  manager.start();
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");

  function isAdded(id: string): boolean {
    return (readSettings(file).settings.connectors?.servers ?? []).some((server) => server.id === id);
  }

  // A broken settings.json is never written over; the owner fixes it first.
  function edit(change: (servers: ConnectorServer[]) => ConnectorServer[]): string | undefined {
    try {
      editServers(file, change);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  function detail(id: string): Response {
    const found = manager.detail(id);
    return found ? Response.json(found) : text("No such connector", 404);
  }

  function getList(): Response {
    return Response.json({ servers: manager.list() });
  }

  async function postAdd(req: Request): Promise<Response> {
    const body = await readBody(req, addBody);
    if (typeof body === "string") return text(body, 400);
    const { server, bearer, secretEnv } = newServer(body);
    if (isAdded(server.id)) return text(`A connector with the id ${server.id} is already added.`, 409);
    const problem = edit((servers) => [...servers, server]);
    if (problem) return text(problem, 409);
    if (bearer) manager.store.saveBearer(server.id, server.url!, bearer);
    if (secretEnv) manager.store.saveSecretEnv(server.id, secretEnv);
    // Notion wants a sign-in first, which Connect (CNF) starts; any other server is listed now.
    if (!("preset" in body)) await manager.refresh(server.id);
    return detail(server.id);
  }

  // Revokes its sign-in, then takes it out of settings.json and credentials.json.
  async function deleteServer(req: IdRequest): Promise<Response> {
    const id = req.params.id;
    if (!isAdded(id)) return text("No such connector", 404);
    const { problem } = readSettings(file);
    if (problem) return text(`Fix settings.json first: ${problem}`, 409);
    const named = manager.detail(id)!.name;
    const { confirmed } = await manager.remove(id);
    const failed = edit((servers) => servers.filter((server) => server.id !== id));
    if (failed) return text(failed, 409);
    const message = confirmed ? null : `Removed here, but ${named} didn't confirm the sign-in ended. Remove desk in ${named}'s settings.`;
    return Response.json({ confirmed, message });
  }

  async function postRefresh(req: IdRequest): Promise<Response> {
    if (!isAdded(req.params.id)) return text("No such connector", 404);
    await manager.refresh(req.params.id);
    return detail(req.params.id);
  }

  // Each named tool on or off for new chats; a chat already made keeps its own.
  async function postTools(req: IdRequest): Promise<Response> {
    const id = req.params.id;
    if (!isAdded(id)) return text("No such connector", 404);
    const body = await readBody(req, toolsBody);
    if (typeof body === "string") return text(body, 400);
    const turned = Object.entries(body.tools);
    const problem = edit((servers) =>
      servers.map((server) => {
        if (server.id !== id) return server;
        const off = new Set(server.toolsOff ?? []);
        for (const [tool, on] of turned) {
          if (on) off.delete(tool);
          else off.add(tool);
        }
        return { ...server, toolsOff: [...off] };
      }),
    );
    return problem ? text(problem, 409) : detail(id);
  }

  async function postAccept(req: IdRequest): Promise<Response> {
    const id = req.params.id;
    if (!isAdded(id)) return text("No such connector", 404);
    const body = await readBody(req, acceptBody);
    if (typeof body === "string") return text(body, 400);
    if (!manager.accept(id, body.tools)) return text("It changed again; look again.", 409);
    return detail(id);
  }

  // Off: new chats leave it out and old chats' calls say it isn't connected.
  async function postOn(req: IdRequest): Promise<Response> {
    const id = req.params.id;
    if (!isAdded(id)) return text("No such connector", 404);
    const body = await readBody(req, onBody);
    if (typeof body === "string") return text(body, 400);
    const problem = edit((servers) => servers.map((server) => (server.id === id ? { ...server, on: body.on } : server)));
    if (problem) return text(problem, 409);
    if (body.on) await manager.refresh(id);
    else manager.forget(id);
    return detail(id);
  }

  // One chat's switch (decision 6). The tools stay in its requests, so its
  // bytes never change; each call is refused while off, and the model is told
  // in a note. Only for a connector the chat pinned, and only while idle, so
  // the note never lands inside a reply.
  async function postToggle(req: IdRequest): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return text("No such thread", 404);
    const body = await readBody(req, toggleBody);
    if (typeof body === "string") return text(body, 400);
    const created = eventsOfTypes(db, ["thread.created"], thread)[0]?.data as EventData["thread.created"] | undefined;
    const pinned = created?.connectors?.find((connector) => connector.id === body.id);
    if (!pinned) return text("This chat didn't start with that connector. Start a new chat to use it.", 409);
    if (deps.replies.isRunning(thread)) return text("Wait for the reply to end before turning a connector off or on.", 409);
    if (!deps.replies.hold(thread)) return text("Wait for this chat's compaction or rewind to end before turning a connector off or on.", 409);
    deps.replies.release(thread);
    const isOff = toggledOff(db, thread, body.id);
    if (isOff === !body.on) return Response.json({ ok: true });
    const note = body.on
      ? `The owner turned ${pinned.name} on again in this chat. Its tools can be used.`
      : `The owner turned ${pinned.name} off in this chat. Its tools will be refused.`;
    const store = () => [
      appendEvent(db, deps.node, deps.clock, { thread, type: "connector.toggled", data: { id: body.id, on: body.on } }),
      appendEvent(db, deps.node, deps.clock, { thread, type: "msg.system", data: { text: note, shown: true } }),
    ];
    for (const event of db.transaction(store).immediate()) deps.bus.publish({ type: "event", event });
    return Response.json({ ok: true });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/connectors": { GET: guarded(getList), POST: guarded(postAdd) },
    "/api/connectors/:id": { GET: guarded((req: IdRequest) => detail(req.params.id)), DELETE: guarded(deleteServer) },
    "/api/connectors/:id/refresh": { POST: guarded(postRefresh) },
    "/api/connectors/:id/tools": { POST: guarded(postTools) },
    "/api/connectors/:id/accept": { POST: guarded(postAccept) },
    "/api/connectors/:id/on": { POST: guarded(postOn) },
    "/api/threads/:id/connectors": { POST: guarded(postToggle) },
  };
}
