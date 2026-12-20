// Settings, Connectors, through the browser (docs/spec/connectors.md, decision
// 10, package CNK): list the servers, add and remove one, list its tools
// again, turn tools on and off, accept a changed tool, and turn a connector
// off or on in one chat; and Connect and Disconnect, the OAuth sign-in whose
// browser comes back through oauth-callback.ts (decision 7, package CNF).
// Every route passes the full guard, and no answer holds a token, a secret or
// a client id. Servers live in settings.json and change through its versioned
// writer; secrets go to credentials.json.
import { dirname, join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { type Connectors, createConnectors, editServers, heldOffAbove, NOTION_URL, notionFake, toggledOff, useConnectors } from "../connectors/index.ts";
import { createMcpClient } from "../connectors/mcp/client.ts";
import { createHttpTransport, Unauthorized } from "../connectors/mcp/http.ts";
import { type AuthContext, type AuthServer, authorizeUrl, ConnectorAuthError, discoverAuth, exchangeCode, newSecrets, registerClient } from "../connectors/oauth.ts";
import { type ConnectorSwitches, loadConnectorSwitches } from "../permissions/rules.ts";
import { type ConnectorServer, connectorId, readSettings } from "../settings/file.ts";
import { appendEvent, eventsOfTypes } from "../store/events.ts";
import type { EventData } from "../types.ts";
import { pendingSignIns } from "./oauth-callback.ts";
import { type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };
type IdRequest = Request & { params: { id: string } };
// What a connector's sign-in keeps between Connect and the callback, in memory
// only. The url names the server it started for; its name and network rules are
// read again at the callback, so a change in between counts.
type Started = { url: string; auth: AuthServer; clientId: string; redirectUri: string; verifier: string };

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
  const permissionsFile = join(dirname(file), "permissions.json");
  const signIns = pendingSignIns(deps.guard);
  // Why a server's last sign-in didn't finish, until its next Connect, Disconnect or Remove.
  const signInProblems = new Map<string, string>();

  function serverOf(id: string): ConnectorServer | undefined {
    return (readSettings(file).settings.connectors?.servers ?? []).find((server) => server.id === id);
  }

  function isAdded(id: string): boolean {
    return serverOf(id) !== undefined;
  }

  // The server a sign-in started for, if settings.json still holds it unchanged.
  // Remove, a settings write or a restore can take it out at any await.
  function sameServer(id: string, url: string): ConnectorServer | undefined {
    const server = serverOf(id);
    const isSame = server?.kind === "remote" && server.url === url;
    return isSame ? server : undefined;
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

  function withSignIn<T extends { id: string; error: string | null }>(status: T): T {
    const problem = signInProblems.get(status.id);
    return problem ? { ...status, error: problem } : status;
  }

  function detail(id: string): Response {
    const found = manager.detail(id);
    return found ? Response.json(withSignIn(found)) : text("No such connector", 404);
  }

  function getList(): Response {
    return Response.json({ servers: manager.list().map(withSignIn) });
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
    signIns.cancel(`connector:${id}`);
    signInProblems.delete(id);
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

  // The name and network rules the manager gives its token store
  // (connectors/index.ts, netFor): non-public addresses only with the owner's
  // switch, or for the dev Notion fake. A broken permissions.json loosens nothing.
  function contextOf(server: ConnectorServer): AuthContext {
    let switches: ConnectorSwitches = {};
    try {
      switches = loadConnectorSwitches(permissionsFile)[server.id] ?? {};
    } catch {}
    const isNotionFake = server.id === "notion" && server.url !== undefined && server.url === notionFake(config.dev);
    return { name: server.name, net: { localAddress: switches.localAddress === true || isNotionFake, deskPort: config.port } };
  }

  // Step 1: a request with no token. A 401's WWW-Authenticate says where to
  // sign in; with none, discovery tries the well-known URLs [M5].
  async function challengeOf(url: string, ctx: AuthContext): Promise<string | null> {
    const client = createMcpClient(createHttpTransport({ url, net: ctx.net }));
    try {
      await client.connect();
      return null;
    } catch (error) {
      return error instanceof Unauthorized ? error.challenge : null;
    } finally {
      void client.close().catch(() => {});
    }
  }

  // Steps 1 to 5: where the server signs in, desk's client id there (saved
  // before the browser leaves), and the authorize URL, which holds the state
  // and the PKCE challenge, never the verifier. The page goes there in the same tab.
  async function postConnect(req: IdRequest): Promise<Response> {
    const id = req.params.id;
    const server = serverOf(id);
    if (!server) return text("No such connector", 404);
    if (server.kind !== "remote") return text("A local server takes its secrets from its environment, not a sign-in.", 409);
    const sessionHash = deps.guard.sessionOf(req)?.hash;
    if (!sessionHash) return text("Unauthorized", 401);
    // The guard let only 127.0.0.1:<desk's port> through, so this is desk's own address.
    const redirectUri = `http://${req.headers.get("host")}/auth/callback`;
    const ctx = contextOf(server);
    signInProblems.delete(id);
    try {
      const challenge = await challengeOf(server.url!, ctx);
      const auth = await discoverAuth(server.url!, challenge, ctx);
      const clientId = manager.store.savedClientId(id, auth.issuer, redirectUri) ?? (await registerClient(auth, redirectUri, ctx));
      const secrets = newSecrets();
      const url = await authorizeUrl(auth, { clientId, redirectUri, secrets });
      // No await from here on, so nothing is saved for a server taken out meanwhile.
      if (!sameServer(id, server.url!)) return text("No such connector", 404);
      manager.store.saveClient(id, { resource: auth.resource, issuer: auth.issuer, clientId, redirectUri, challenge });
      const started: Started = { url: server.url!, auth, clientId, redirectUri, verifier: secrets.verifier };
      // A new Connect replaces this server's old one, whose state stops working.
      signIns.begin({ flow: `connector:${id}`, state: secrets.state, sessionHash, finish: (params) => finishConnect(id, params, started) });
      return Response.json({ url });
    } catch (error) {
      const reason = error instanceof ConnectorAuthError ? error.message : `desk couldn't start the ${server.name} sign-in.`;
      return Response.json({ error: reason }, { status: 502 });
    }
  }

  // Step 6. Returns why it didn't work, or null once the tokens are saved. The
  // code is redeemed only at the server this sign-in started with, under the
  // owner's switches as they are now. No text from the server is shown: a
  // ConnectorAuthError holds only desk's words.
  async function signInProblem(id: string, params: URLSearchParams, started: Started, ctx: AuthContext): Promise<string | null> {
    const { auth } = started;
    // RFC 9207: a named issuer must be this one, and a server that says it names one must.
    const issuers = params.getAll("iss");
    if (issuers.some((iss) => iss !== auth.issuer)) return `${ctx.name}'s answer came from another sign-in server.`;
    if (auth.issRequired && issuers.length === 0) return `${ctx.name}'s answer didn't say which sign-in server sent it.`;
    if (params.has("error")) return "You didn't allow desk.";
    const codes = params.getAll("code");
    if (codes.length !== 1) return `${ctx.name} sent no sign-in code.`;
    try {
      const exchange = { code: codes[0]!, verifier: started.verifier, clientId: started.clientId, redirectUri: started.redirectUri };
      const tokens = await exchangeCode(auth, exchange, ctx, Date.now());
      // The server can leave settings.json while the code is exchanged.
      if (sameServer(id, started.url)) manager.store.saveSignIn(id, tokens);
      return null;
    } catch (error) {
      return error instanceof ConnectorAuthError ? error.message : `desk couldn't finish the ${ctx.name} sign-in.`;
    }
  }

  // Signed in, the server's tools are listed at once. Either way the browser
  // goes back to Settings, which reads the outcome from this server's status.
  // A server taken out or moved since Connect gets nothing: its code isn't sent.
  async function finishConnect(id: string, params: URLSearchParams, started: Started): Promise<string> {
    const server = sameServer(id, started.url);
    if (!server) return "/#settings/connectors";
    const problem = await signInProblem(id, params, started, contextOf(server));
    if (problem) signInProblems.set(id, problem);
    else await manager.refresh(id);
    return "/#settings/connectors";
  }

  // Revokes the sign-in and deletes its tokens; the client id stays for the
  // next Connect. An unconfirmed revoke shows in the status's error.
  async function postDisconnect(req: IdRequest): Promise<Response> {
    const id = req.params.id;
    if (!isAdded(id)) return text("No such connector", 404);
    signIns.cancel(`connector:${id}`);
    signInProblems.delete(id);
    const { confirmed } = await manager.disconnect(id);
    return Response.json({ ...manager.detail(id)!, confirmed });
  }

  // What a call in this chat gets, for each connector it started with. The
  // page asks rather than working it out from the chat's own events, because
  // a fork and a child take the state of chats the page may not have loaded.
  function getToggles(req: IdRequest): Response {
    const thread = req.params.id;
    if (!findThread.get(thread)) return text("No such thread", 404);
    const created = eventsOfTypes(db, ["thread.created"], thread)[0]?.data as EventData["thread.created"] | undefined;
    const connectors = (created?.connectors ?? []).map((pinned) => {
      const heldAbove = heldOffAbove(db, thread, pinned.id);
      return { id: pinned.id, off: heldAbove || toggledOff(db, thread, pinned.id), heldAbove };
    });
    return Response.json({ connectors });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/connectors": { GET: guarded(getList), POST: guarded(postAdd) },
    "/api/connectors/:id": { GET: guarded((req: IdRequest) => detail(req.params.id)), DELETE: guarded(deleteServer) },
    "/api/connectors/:id/connect": { POST: guarded(postConnect) },
    "/api/connectors/:id/disconnect": { POST: guarded(postDisconnect) },
    "/api/connectors/:id/refresh": { POST: guarded(postRefresh) },
    "/api/connectors/:id/tools": { POST: guarded(postTools) },
    "/api/connectors/:id/accept": { POST: guarded(postAccept) },
    "/api/connectors/:id/on": { POST: guarded(postOn) },
    "/api/threads/:id/connectors": { GET: guarded(getToggles), POST: guarded(postToggle) },
    ...signIns.routes,
  };
}
