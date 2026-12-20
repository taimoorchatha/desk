// Sign in with ChatGPT's routes (docs/spec/chatgpt.md, decision 4), on the
// fake sign-in server reached through the connection's fetch.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import type { Guard } from "../../src/http/guard.ts";
import { ISSUER } from "../../src/llm/chatgpt/oauth.ts";
import { NO_PLAN_USE } from "../../src/llm/chatgpt/session.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { useFakeHome } from "../llm/fake-api.ts";
import { createFakeOAuth, signInThrough } from "../llm/chatgpt/fake-oauth.ts";
import { startDesk } from "./server.ts";

let home: ReturnType<typeof useFakeHome>;
let oauth: ReturnType<typeof createFakeOAuth>;
let connection: ReturnType<typeof createConnection>;
let guard: Guard;
let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  home = useFakeHome();
  oauth = createFakeOAuth();
  connection = createConnection({ home: home.home, env: {}, forceFake: false, fetch: oauth.fetch as any });
  desk = startDesk({ extraRoutes: (given) => ((guard = given), createCredentialRoutes({ guard: given, connection })) });
});
afterEach(() => {
  desk.stop();
  home.restore();
});

const post = (path: string, headers = desk.headers) => fetch(`http://${desk.host}${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });

test("starting a sign-in needs a session, and answers the authorize URL without the verifier", async () => {
  const { cookie: _cookie, "x-desk-session": _page, ...signedOut } = desk.headers;
  expect((await post("/api/chatgpt/signin", signedOut)).status).toBe(401);
  expect((await post("/api/chatgpt/signin", { ...desk.headers, origin: "http://evil.example" })).status).toBe(403);

  const res = await post("/api/chatgpt/signin");
  const { url } = await res.json();
  const asked = new URL(url);

  expect(res.status).toBe(200);
  expect(`${asked.origin}${asked.pathname}`).toBe(`${ISSUER}/api/accounts/authorize`);
  expect(asked.searchParams.get("redirect_uri")).toBe(`http://${desk.host}/auth/callback`);
  expect(asked.searchParams.get("client_id")).toBe("dynamic_agent_client");
  expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
  expect(asked.searchParams.get("state")).toMatch(/^[\w-]{43}$/);
  expect([...asked.searchParams.keys()]).not.toContain("code_verifier");
  expect(res.headers.get("cache-control")).toBe("no-store");
});

test("a sign-in server that can't be reached says so, and nothing is pending", async () => {
  oauth.control.down = true;
  const res = await post("/api/chatgpt/signin");

  expect(res.status).toBe(502);
  expect(await res.json()).toEqual({ error: "desk couldn't reach ChatGPT's sign-in server." });
});

test("signing out needs a session and revokes the refresh token", async () => {
  await signInThrough(connection.chatgpt.session, oauth);
  const { cookie: _cookie, "x-desk-session": _page, ...signedOut } = desk.headers;
  expect((await post("/api/chatgpt/signout", signedOut)).status).toBe(401);
  expect(connection.status().chatgpt.signedIn).toBe(true);

  const res = await post("/api/chatgpt/signout");

  expect(await res.json()).toEqual({ confirmed: true, chatgpt: { signedIn: false, email: null, planUse: false, error: null } });
  expect(oauth.log.filter((entry) => entry.path === "/api/accounts/oauth/revoke").map((entry) => entry.token)).toEqual(["1"]);
});

// The browser coming back from OpenAI: a top-level GET with no session and no Origin.
const back = (url: string, host = desk.host) => fetch(url, { headers: { host }, redirect: "manual" });
const startSignIn = async (headers = desk.headers): Promise<string> => (await (await post("/api/chatgpt/signin", headers)).json()).url;
const exchanges = () => oauth.log.filter((entry) => entry.grant_type === "authorization_code").length;
const chatgpt = () => connection.status().chatgpt;

test("the callback finishes the sign-in once, makes no desk session, and goes back to Settings", async () => {
  const returnTo = oauth.approve(await startSignIn(), "allow");
  const res = await back(returnTo);

  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/#settings/providers");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("set-cookie")).toBeNull();
  expect(chatgpt()).toMatchObject({ signedIn: true, planUse: true, error: null });
  const replay = await back(returnTo);
  expect([replay.status, await replay.text()]).toEqual([400, "desk isn't waiting for this sign-in"]);
  expect(exchanges()).toBe(1);
  for (const token of oauth.issued) expect(JSON.stringify(connection.status())).not.toContain(token);
});

test("no sign-in pending, a wrong or repeated state, or localhost changes nothing, and the real one still works", async () => {
  expect((await back(`http://${desk.host}/auth/callback?code=x&state=y`)).status).toBe(400);
  const returnTo = new URL(oauth.approve(await startSignIn(), "allow"));
  const state = returnTo.searchParams.get("state")!;
  const tampered = (change: (params: URLSearchParams) => void) => {
    const url = new URL(returnTo);
    change(url.searchParams);
    return back(url.toString());
  };

  // The last character must differ: a 32-byte state ends in "A" one time in 16.
  const otherLast = state.endsWith("A") ? "B" : "A";
  expect((await tampered((params) => params.set("state", `${state.slice(0, -1)}${otherLast}`))).status).toBe(400);
  expect((await tampered((params) => params.append("state", state))).status).toBe(400);
  expect((await back(returnTo.toString(), returnTo.host.replace("127.0.0.1", "localhost"))).status).toBe(421);
  expect(exchanges()).toBe(0);
  expect((await back(returnTo.toString())).status).toBe(303);
  expect(chatgpt().signedIn).toBe(true);
});

test("a sign-in whose session ended doesn't finish", async () => {
  const returnTo = oauth.approve(await startSignIn(), "allow");
  guard.revoke("all");

  expect((await back(returnTo)).status).toBe(400);
  expect([exchanges(), chatgpt().signedIn]).toEqual([0, false]);
});

test("a declined sign-in, another issuer or a missing client id says why and exchanges nothing", async () => {
  const cases: [(params: URLSearchParams) => void, string][] = [
    [() => {}, "You didn't allow desk."],
    [(params) => params.set("iss", "https://evil.example"), "ChatGPT's answer came from another issuer."],
    [(params) => params.delete("client_id"), "ChatGPT sent a client id desk can't use."],
    [(params) => params.set("client_id", "dynamic_agent_client"), "ChatGPT sent a client id desk can't use."],
  ];
  for (const [index, [change, words]] of cases.entries()) {
    const returnTo = new URL(oauth.approve(await startSignIn(), index === 0 ? "deny" : "allow"));
    change(returnTo.searchParams);
    expect((await back(returnTo.toString())).status).toBe(303);
    expect(chatgpt()).toMatchObject({ signedIn: false, error: words });
  }
  expect(exchanges()).toBe(0);
});

test("a later sign-in may not change the client id, and one without plan use says so", async () => {
  await back(oauth.approve(await startSignIn(), "allow"));
  const changed = new URL(oauth.approve(await startSignIn(), "allow"));
  changed.searchParams.set("client_id", "oaiapp_other");
  await back(changed.toString());
  expect(chatgpt().error).toBe("ChatGPT sent a client id desk can't use.");

  await back(oauth.approve(await startSignIn(), "no-plan"));
  expect(chatgpt()).toMatchObject({ signedIn: true, planUse: false, error: NO_PLAN_USE });
  expect(exchanges()).toBe(2);
});
