import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SessionInfo } from "../../src/http/guard.ts";
import { createSessionRoutes } from "../../src/http/sessions.ts";
import { signedInHeaders, startDesk } from "./server.ts";

type Headers = Record<string, string>;
let desk: ReturnType<typeof startDesk>;
let other: Headers; // a second signed-in browser
let cleared: string;

beforeEach(() => {
  desk = startDesk({ extraRoutes: (guard) => createSessionRoutes(guard) });
  const guard = desk.deps.guard;
  const cookieName = `desk_session_${desk.server.port}`;
  other = { ...desk.headers, ...signedInHeaders(desk.server.port!, guard.redeem(guard.newSetupCode())!) };
  cleared = `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
});

afterEach(() => {
  desk.stop();
});

function post(path: string, body: unknown, headers: Headers = desk.headers): Promise<Response> {
  const init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
  return fetch(`http://${desk.host}${path}`, init);
}

const list = (headers: Headers) => fetch(`http://${desk.host}/api/sessions`, { headers });

// Opens /api/live as one browser, and records the code it is closed with.
async function liveSocket(headers: Headers) {
  // Bun's WebSocket accepts headers; its types only describe the browser constructor.
  const ws = new WebSocket(`ws://${desk.host}/api/live`, { headers } as unknown as string[]);
  const socket = { ws, closedWith: 0 };
  ws.onclose = (e) => (socket.closedWith = e.code);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return socket;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("the list names each signed-in browser and marks the one asking", async () => {
  const sessions = (await (await list(desk.headers)).json()) as SessionInfo[];
  expect(sessions).toHaveLength(2);
  expect(sessions.filter((session) => session.current)).toHaveLength(1);
  expect(Object.keys(sessions[0]!).sort()).toEqual(["browser", "createdAt", "current", "expiresAt", "id", "method"]);
  expect(sessions[0]!.id).toMatch(/^[0-9a-f]{16}$/);
  expect((await list({ ...desk.headers, cookie: "" })).status).toBe(401);
});

test("signing out closes that browser's socket with 4401 and leaves the other browser alone", async () => {
  const [mine, theirs] = [await liveSocket(desk.headers), await liveSocket(other)];
  const res = await post("/api/sign-out", {});
  expect(await res.json()).toEqual({ ok: true });
  expect(res.headers.get("set-cookie")).toBe(cleared);
  await until(() => mine.closedWith === 4401);
  expect((await list(desk.headers)).status).toBe(401);

  expect((await list(other)).status).toBe(200);
  expect(theirs.closedWith).toBe(0);
  theirs.ws.close();
});

test("one browser is revoked by its id, and everywhere signs out this one too", async () => {
  const sessions = (await (await list(desk.headers)).json()) as SessionInfo[];
  const theirs = await liveSocket(other);
  const otherId = sessions.find((session) => !session.current)!.id;
  expect(await (await post("/api/sessions/revoke", { id: otherId })).json()).toEqual({ ok: true, signedOut: 1 });
  await until(() => theirs.closedWith === 4401);
  expect((await list(other)).status).toBe(401);
  expect((await list(desk.headers)).status).toBe(200);

  const mine = await liveSocket(desk.headers);
  const everywhere = await post("/api/sessions/revoke", { all: true });
  expect(await everywhere.json()).toEqual({ ok: true, signedOut: 1 });
  expect(everywhere.headers.get("set-cookie")).toBe(cleared);
  await until(() => mine.closedWith === 4401);
  expect((await list(desk.headers)).status).toBe(401);
});

test("the session routes refuse a bad body, another origin and a browser that isn't signed in", async () => {
  expect((await post("/api/sessions/revoke", { id: "all" })).status).toBe(400);
  expect((await post("/api/sessions/revoke", { all: false })).status).toBe(400);
  expect((await post("/api/sign-out", {}, { ...desk.headers, origin: "http://evil.example" })).status).toBe(403);
  expect((await post("/api/sessions/revoke", { all: true }, { ...desk.headers, cookie: "" })).status).toBe(401);
  expect((await list(desk.headers)).status).toBe(200);
  expect((await list(other)).status).toBe(200);
});
