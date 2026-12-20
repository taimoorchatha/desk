// The one /auth/callback (docs/spec/connectors.md decision 7, chatgpt.md
// decision 4): a table of pending sign-ins, each tied to a flow, a state and
// the session that started it, and a connector's Connect and Disconnect
// through it, on the real HTTP stack. Fakes only; no real server is contacted.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useConnectors } from "../../src/connectors/index.ts";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import type { Guard } from "../../src/http/guard.ts";
import { createPendingSignIns, type PendingSignIns, pendingSignIns } from "../../src/http/oauth-callback.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { fakeMcpHttp } from "../connectors/fake-mcp.ts";
import { createFakeOAuth } from "../connectors/fake-oauth.ts";
import { createFakeOAuth as createChatGptOAuth } from "../llm/chatgpt/fake-oauth.ts";
import { useFakeHome } from "../llm/fake-api.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let guard: Guard;

// The browser coming back: a top-level GET with no session and no Origin.
const back = (query: string, host = desk.host) => fetch(`http://${desk.host}/auth/callback?${query}`, { headers: { host }, redirect: "manual" });

describe("the table", () => {
  let table: PendingSignIns;
  let clock: number;
  let finished: { flow: string; params: Record<string, string> }[];

  beforeEach(() => {
    clock = 1_000_000;
    finished = [];
    desk = startDesk({
      extraRoutes: (given) => {
        guard = given;
        table = createPendingSignIns(given, () => clock);
        return table.routes;
      },
    });
  });
  afterEach(() => desk.stop());

  const sessionHash = () => guard.sessionOf(new Request(`http://${desk.host}/`, { headers: desk.headers }))!.hash;
  const begin = (flow: string, state: string, hash = sessionHash()) =>
    table.begin({ flow, state, sessionHash: hash, finish: async (params) => (finished.push({ flow, params: Object.fromEntries(params) }), `/#${flow}`) });

  test("each flow's state finishes its own sign-in, once, and goes where that flow says", async () => {
    begin("chatgpt", "state-one");
    begin("connector:notion", "state-two");

    const res = await back("state=state-two&code=c");
    expect([res.status, res.headers.get("location"), res.headers.get("referrer-policy"), res.headers.get("set-cookie")]).toEqual([303, "/#connector:notion", "no-referrer", null]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await back("state=state-two&code=c")).status).toBe(400);
    expect((await back("state=state-one")).headers.get("location")).toBe("/#chatgpt");
    expect(finished).toEqual([
      { flow: "connector:notion", params: { state: "state-two", code: "c" } },
      { flow: "chatgpt", params: { state: "state-one" } },
    ]);
  });

  test("no match, two states or another Host uses nothing up, and the real state still works", async () => {
    begin("chatgpt", "state-one");

    const refused = await back("state=state-onf");
    expect([refused.status, await refused.text()]).toEqual([400, "desk isn't waiting for this sign-in"]);
    expect((await back("state=state-one&state=state-one")).status).toBe(400);
    expect((await back("code=c")).status).toBe(400);
    expect((await back("state=state-one", desk.host.replace("127.0.0.1", "localhost"))).status).toBe(421);
    expect(finished).toEqual([]);
    expect((await back("state=state-one")).status).toBe(303);
  });

  test("a new start replaces its flow's old one, and at most four wait", async () => {
    begin("connector:notion", "old");
    begin("connector:notion", "new");
    for (const id of ["a", "b", "c", "d"]) begin(`connector:${id}`, `state-${id}`);

    expect((await back("state=old")).status).toBe(400);
    // The oldest, notion's newer state, went when the fourth other flow began.
    expect((await back("state=new")).status).toBe(400);
    for (const id of ["a", "b", "c", "d"]) expect((await back(`state=state-${id}`)).status).toBe(303);
  });

  test("cancel, ten minutes, or the starting session ending voids a sign-in", async () => {
    begin("chatgpt", "cancelled");
    table.cancel("chatgpt");
    expect((await back("state=cancelled")).status).toBe(400);

    begin("chatgpt", "in-time");
    clock += 10 * 60_000 - 1;
    expect((await back("state=in-time")).status).toBe(303);
    begin("chatgpt", "late");
    clock += 10 * 60_000;
    expect((await back("state=late")).status).toBe(400);
    expect((await back("state=late")).status).toBe(400);

    begin("chatgpt", "gone");
    begin("connector:notion", "other-session", "a-session-that-was-never-made");
    guard.revoke("all");
    expect((await back("state=gone")).status).toBe(400);
    expect((await back("state=other-session")).status).toBe(400);
    expect(finished.map((each) => each.params.state)).toEqual(["in-time"]);
  });

  test("one desk's guard has one table, which ChatGPT's routes and the connectors' share", () => {
    expect(pendingSignIns(guard)).toBe(pendingSignIns(guard));
    expect(pendingSignIns(guard)).not.toBe(table);
  });
});

// A connector's sign-in, end to end on 127.0.0.1: the fake authorization
// server and the fake MCP server share one origin, as Notion's do, and the
// owner's switch lets desk reach this machine. ChatGPT's fake is reached
// through the connection's fetch, so both flows wait in one table.
describe("a connector's sign-in", () => {
  let oauth: ReturnType<typeof createFakeOAuth>;
  let remote: ReturnType<typeof Bun.serve>;
  let url: string;
  let home: ReturnType<typeof useFakeHome>;
  let chatgpt: ReturnType<typeof createChatGptOAuth>;
  let connection: ReturnType<typeof createConnection>;

  beforeEach(() => {
    home = useFakeHome();
    chatgpt = createChatGptOAuth();
    connection = createConnection({ home: home.home, env: {}, forceFake: false, fetch: chatgpt.fetch as any });
    // The first access token the fake issues is the one the MCP server takes.
    const mcp = fakeMcpHttp({ tools: [{ name: "search", description: "Search.", inputSchema: { type: "object" } }] }, { token: "fake-access-1" });
    remote = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (new URL(req.url).pathname === "/mcp" ? mcp.handle(req) : oauth.handle(req)) });
    oauth = createFakeOAuth(`http://127.0.0.1:${remote.port}`);
    url = `http://127.0.0.1:${remote.port}/mcp`;
    desk = startDesk({ extraRoutes: (given) => ((guard = given), createCredentialRoutes({ guard: given, connection })) });
    writeFileSync(join(dirname(desk.deps.settingsFile!), "permissions.json"), JSON.stringify({ rules: [], connectors: { wiki: { localAddress: true } } }));
  });
  afterEach(() => {
    useConnectors(undefined);
    desk.stop();
    remote.stop(true);
    home.restore();
  });

  const send = (path: string, body: unknown = {}, headers = desk.headers) =>
    fetch(`http://${desk.host}${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const addWiki = () => send("/api/connectors", { kind: "remote", id: "wiki", name: "Wiki", url });
  const connect = async (): Promise<string> => (await (await send("/api/connectors/wiki/connect")).json()).url;
  const wiki = async () => (await desk.api("/api/connectors/wiki")).json();
  const saved = () => JSON.parse(readFileSync(join(dirname(desk.deps.settingsFile!), "credentials.json"), "utf8")).connectors.wiki;
  const savedOrNone = () => {
    const file = join(dirname(desk.deps.settingsFile!), "credentials.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).connectors?.wiki : undefined;
  };
  const putSettings = (settings: unknown) =>
    fetch(`http://${desk.host}/api/settings`, { method: "PUT", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify({ settings }) });
  // Holds one fake route until the returned release is called.
  const hold = (route: string) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const original = oauth.routes[route]!;
    oauth.routes[route] = async (fields, at) => (await held, original(fields, at));
    return release;
  };
  const count = (path: string, grant?: string) => oauth.log.filter((entry) => entry.path === path && (grant === undefined || entry.fields.grant_type === grant)).length;
  const query = (returnTo: string) => new URL(returnTo).search.slice(1);

  test("Connect registers desk, the callback signs in once and lists the tools, and no answer holds a token", async () => {
    await addWiki();
    expect(await wiki()).toMatchObject({ connected: false });
    const authorize = new URL(await connect());
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`http://127.0.0.1:${remote.port}/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ client_id: "fake-client-1", redirect_uri: `http://${desk.host}/auth/callback`, resource: url, scope: "default", code_challenge_method: "S256" });
    expect([...authorize.searchParams.keys()]).not.toContain("code_verifier");

    const returnTo = oauth.approve(authorize.toString(), "allow");
    const res = await back(query(returnTo));
    expect([res.status, res.headers.get("location"), res.headers.get("set-cookie")]).toEqual([303, "/#settings/connectors", null]);
    expect(await wiki()).toMatchObject({ connected: true, workspace: "Fake Workspace", tools: { on: 1, total: 1 }, error: null });
    expect(saved()).toMatchObject({ clientId: "fake-client-1", issuer: `http://127.0.0.1:${remote.port}`, tokens: { access: "fake-access-1", refresh: "fake-refresh-1" } });
    expect((await back(query(returnTo))).status).toBe(400);
    expect(count("/token", "authorization_code")).toBe(1);
    const answers = await (await desk.api("/api/connectors")).text();
    for (const secret of ["fake-access-1", "fake-refresh-1", "fake-client-1"]) expect(answers).not.toContain(secret);

    // A second Connect reuses the saved client id: registering again could orphan the grant.
    expect(new URL(await connect()).searchParams.get("client_id")).toBe("fake-client-1");
    expect(count("/register")).toBe(1);
  });

  test("a refusal, another issuer, a missing iss or no code says why and exchanges nothing", async () => {
    await addWiki();
    const cases: [(params: URLSearchParams) => void, string][] = [
      [(params) => (params.delete("code"), params.set("error", "access_denied")), "You didn't allow desk."],
      [(params) => params.set("iss", "https://evil.example"), "Wiki's answer came from another sign-in server."],
      [(params) => params.delete("iss"), "Wiki's answer didn't say which sign-in server sent it."],
      [(params) => params.delete("code"), "Wiki sent no sign-in code."],
      [(params) => params.append("code", "another"), "Wiki sent no sign-in code."],
    ];
    for (const [change, words] of cases) {
      const returnTo = new URL(oauth.approve(await connect(), "allow"));
      change(returnTo.searchParams);
      expect((await back(returnTo.search.slice(1))).status).toBe(303);
      expect(await wiki()).toMatchObject({ connected: false, error: words });
    }
    expect(count("/token")).toBe(0);
  });

  test("a code the server refuses says so in desk's words, and the next Connect clears it", async () => {
    await addWiki();
    const returnTo = new URL(oauth.approve(await connect(), "allow"));
    returnTo.searchParams.set("code", "code-that-was-never-issued");
    await back(returnTo.search.slice(1));
    expect((await wiki()).error).toBe("Wiki's sign-in server refused desk (invalid_grant).");
    await connect();
    expect((await wiki()).error).not.toContain("refused desk");
  });

  test("Connect needs a session, a remote server it knows, and a sign-in with PKCE", async () => {
    const { cookie: _cookie, "x-desk-session": _page, ...signedOut } = desk.headers;
    await addWiki();
    expect((await send("/api/connectors/wiki/connect", {}, signedOut)).status).toBe(401);
    expect((await send("/api/connectors/nope/connect")).status).toBe(404);
    await send("/api/connectors", { kind: "local", id: "notes", name: "Notes", command: ["/nonexistent/notes-mcp"] });
    expect((await send("/api/connectors/notes/connect")).status).toBe(409);

    delete oauth.docs.server.code_challenge_methods_supported;
    const res = await send("/api/connectors/wiki/connect");
    expect([res.status, await res.json()]).toEqual([502, { error: "Wiki's sign-in doesn't support PKCE, so desk won't use it." }]);
    expect(count("/register")).toBe(0);
  });

  test("a server on this machine without the owner's switch is refused before anything is sent", async () => {
    await addWiki();
    writeFileSync(join(dirname(desk.deps.settingsFile!), "permissions.json"), JSON.stringify({ rules: [] }));
    const res = await send("/api/connectors/wiki/connect");
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("Allow local addresses for this server in Guard rails.");
    expect(oauth.log).toEqual([]);
  });

  test("ChatGPT's sign-in and a connector's wait at once, and each finishes its own", async () => {
    await addWiki();
    const toWiki = oauth.approve(await connect(), "allow");
    const signIn = (await (await send("/api/chatgpt/signin")).json()).url;
    const toChatGpt = chatgpt.approve(signIn, "allow");

    expect((await back(query(toChatGpt))).headers.get("location")).toBe("/#settings/providers");
    expect((await back(query(toWiki))).headers.get("location")).toBe("/#settings/connectors");
    expect(connection.status().chatgpt.signedIn).toBe(true);
    expect((await wiki()).connected).toBe(true);
  });

  test("Disconnect revokes the refresh token, keeps the client id, and voids a sign-in in progress", async () => {
    await addWiki();
    await back(query(oauth.approve(await connect(), "allow")));
    const waiting = oauth.approve(await connect(), "allow");

    const res = await send("/api/connectors/wiki/disconnect");
    expect(await res.json()).toMatchObject({ id: "wiki", connected: false, confirmed: true, error: null });
    expect(oauth.revoked).toEqual(["fake-refresh-1"]);
    expect(saved()).toMatchObject({ clientId: "fake-client-1" });
    expect(saved().tokens).toBeUndefined();
    expect((await back(query(waiting))).status).toBe(400);
    expect((await send("/api/connectors/nope/disconnect")).status).toBe(404);
  });

  test("removing a server voids its sign-in in progress", async () => {
    await addWiki();
    const waiting = oauth.approve(await connect(), "allow");
    const removed = await fetch(`http://${desk.host}/api/connectors/wiki`, { method: "DELETE", headers: { ...desk.headers, "content-type": "application/json" }, body: "{}" });
    expect(removed.status).toBe(200);
    expect((await back(query(waiting))).status).toBe(400);
    expect(count("/token")).toBe(0);
  });

  test("a restore or a settings write that takes the server out while its sign-in waits leaves nothing to exchange or save", async () => {
    await putSettings({});
    await addWiki();
    const waiting = oauth.approve(await connect(), "allow");
    const versions: string[] = (await (await desk.api("/api/settings")).json()).versions;
    expect((await send("/api/settings/restore", { stamp: versions[0] })).status).toBe(200);
    expect((await back(query(waiting))).headers.get("location")).toBe("/#settings/connectors");

    await addWiki();
    const again = oauth.approve(await connect(), "allow");
    expect((await putSettings({ connectors: { servers: [] } })).status).toBe(200);
    expect((await back(query(again))).status).toBe(303);
    expect(count("/token")).toBe(0);
    expect(savedOrNone()?.tokens).toBeUndefined();
  });

  test("Remove while Connect is discovering: Connect answers 404 and saves nothing for the server", async () => {
    await addWiki();
    const release = hold("GET /.well-known/oauth-authorization-server");
    const connecting = send("/api/connectors/wiki/connect");
    while (count("/.well-known/oauth-authorization-server") === 0) await Bun.sleep(5);
    const removed = await fetch(`http://${desk.host}/api/connectors/wiki`, { method: "DELETE", headers: { ...desk.headers, "content-type": "application/json" }, body: "{}" });
    expect(removed.status).toBe(200);
    release();
    expect((await connecting).status).toBe(404);
    expect(savedOrNone()).toBeUndefined();
    expect(count("/token")).toBe(0);
  });

  test("a server taken out while its code is exchanged keeps no tokens", async () => {
    await addWiki();
    const waiting = oauth.approve(await connect(), "allow");
    const release = hold("POST /token");
    const returning = back(query(waiting));
    while (count("/token") === 0) await Bun.sleep(5);
    expect((await putSettings({ connectors: { servers: [] } })).status).toBe(200);
    release();
    expect((await returning).status).toBe(303);
    expect(savedOrNone()?.tokens).toBeUndefined();
  });

  test("the owner turning the local-address switch off between Connect and the callback stops the exchange", async () => {
    await addWiki();
    const waiting = oauth.approve(await connect(), "allow");
    writeFileSync(join(dirname(desk.deps.settingsFile!), "permissions.json"), JSON.stringify({ rules: [] }));
    expect((await back(query(waiting))).status).toBe(303);
    expect(count("/token")).toBe(0);
    expect(await wiki()).toMatchObject({ connected: false, error: expect.stringContaining("Allow local addresses for this server in Guard rails.") });
  });
});
