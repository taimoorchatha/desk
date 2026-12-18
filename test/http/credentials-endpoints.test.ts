import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { fakeApi, GOOD_KEY, useFakeHome } from "../llm/fake-api.ts";
import { startDesk } from "./server.ts";

const SERVER_KEY = "sk-local-0123456789";
const LOCAL = "http://127.0.0.1:8000/v1";
const LAN = "http://192.168.1.50:8000/v1";

let fake: ReturnType<typeof useFakeHome>;
let desk: ReturnType<typeof startDesk>;
let bodies: string[];
// Every request the model servers got: its address, redirect mode and Authorization header.
let served: { url: string; redirect?: string; auth: string | null }[];

// Answers for a server that accepts SERVER_KEY, and for Anthropic.
function fetchStub(refusalText = "Incorrect API key provided") {
  const anthropic = fakeApi();
  return (async (input: string, init?: RequestInit) => {
    if (!String(input).includes("/v1/models") || String(input).includes("anthropic")) return anthropic.fetch(input, init);
    const auth = new Headers(init?.headers).get("authorization");
    served.push({ url: String(input), redirect: init?.redirect, auth });
    if (String(input).startsWith("http://127.0.0.1:9999")) throw new Error("connect refused");
    const isGood = auth === `Bearer ${SERVER_KEY}`;
    return isGood ? Response.json({ data: [] }) : Response.json({ error: { message: `${refusalText}: ${auth?.slice(7)}` } }, { status: 401 });
  }) as any;
}

function setEndpoints(baseUrls: string[]) {
  const endpoints = baseUrls.map((baseUrl, i) => ({ id: `local${i ? i + 1 : ""}`, name: "Local", kind: "other", baseUrl }));
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints }));
}

beforeEach(() => {
  fake = useFakeHome();
  served = [];
  bodies = [];
  setEndpoints([LOCAL]);
  const connection = createConnection({ home: fake.home, env: {}, forceFake: false, fetch: fetchStub() });
  desk = startDesk({ extraRoutes: (guard) => createCredentialRoutes({ guard, connection }) });
});

afterEach(() => {
  desk.stop();
  fake.restore();
});

async function call(method: "POST" | "DELETE", path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://${desk.host}${path}`, { method, headers: { ...desk.headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, json: text.startsWith("{") ? JSON.parse(text) : text };
}
const saveKey = (provider: string, apiKey: string) => call("POST", "/api/credentials", { provider, apiKey });
const savedFile = () => JSON.parse(readFileSync(join(fake.home, "credentials.json"), "utf8"));

test("a key is tried on the server first, saved only if it works, and never echoed", async () => {
  const refused = await saveKey("local", "sk-wrong-key-123");
  expect(refused.status).toBe(400);
  expect(refused.json.error).toBe("The key for Local was refused: Incorrect API key provided: [key]");
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(false);

  const saved = await saveKey("local", SERVER_KEY);
  expect(saved.status).toBe(200);
  expect(saved.json.endpoints[0]).toMatchObject({ id: "local", baseUrl: LOCAL, hasKey: true, keySource: "file", reachable: true, error: null });
  expect(savedFile()).toEqual({ keys: { [LOCAL]: { apiKey: SERVER_KEY } } });
  expect(served.at(-1)).toMatchObject({ url: `${LOCAL}/models`, redirect: "error", auth: `Bearer ${SERVER_KEY}` });
  const logged: unknown[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args) => void logged.push(...args));
  bodies.push(await (await desk.api("/api/log")).text());
  spy.mockRestore();
  expect([...bodies, JSON.stringify(logged)].join()).not.toContain(SERVER_KEY);
});

test("forgetting one provider's key keeps the other's, in both directions", async () => {
  await saveKey("anthropic", GOOD_KEY);
  await saveKey("local", SERVER_KEY);
  const forgotten = await call("DELETE", "/api/credentials?provider=local");
  expect(forgotten.json.endpoints[0].hasKey).toBe(false);
  expect(savedFile()).toEqual({ anthropic: { apiKey: GOOD_KEY } });
  await saveKey("local", SERVER_KEY);
  await call("DELETE", "/api/credentials");
  expect(savedFile()).toEqual({ keys: { [LOCAL]: { apiKey: SERVER_KEY } } });
});

test("a key is refused for plain http to another machine before anything is sent", async () => {
  setEndpoints([LAN]);
  const res = await saveKey("local", SERVER_KEY);
  expect(res.json.error).toBe("A key goes only over https or to this machine.");
  expect(served).toEqual([]);
  const status = await call("POST", "/api/credentials/check", { provider: "local" });
  expect(status.json.endpoints[0].warning).toContain("unencrypted");
  expect(served.at(-1)!.auth).toBeNull();
});

test("a changed address has no key, and the key is back when the address is", async () => {
  await saveKey("local", SERVER_KEY);
  setEndpoints(["http://127.0.0.1:8001/v1"]);
  const moved = await call("POST", "/api/credentials/check", { provider: "local" });
  expect(moved.json.endpoints[0]).toMatchObject({ hasKey: false, keySource: null });
  expect(served.at(-1)).toMatchObject({ url: "http://127.0.0.1:8001/v1/models", auth: null });
  setEndpoints([LOCAL]);
  expect((await call("POST", "/api/credentials/check", { provider: "local" })).json.endpoints[0].hasKey).toBe(true);
});

test("an endpoint typed as localhost is saved and asked as 127.0.0.1, key included", async () => {
  setEndpoints(["http://localhost:8000/v1"]);
  await saveKey("local", SERVER_KEY);
  expect(Object.keys(savedFile().keys)).toEqual([LOCAL]);
  expect(served.every((request) => request.url.startsWith("http://127.0.0.1:8000"))).toBe(true);
});

test("an unreachable server and an unknown provider are said plainly", async () => {
  setEndpoints(["http://127.0.0.1:9999/v1"]);
  const down = await call("POST", "/api/credentials/check", { provider: "local" });
  expect(down.json.reason).toBe("Can't reach Local at 127.0.0.1:9999. Is it running?");
  expect(down.json.endpoints[0]).toMatchObject({ reachable: false, error: down.json.reason });
  expect((await saveKey("nobody", SERVER_KEY)).status).toBe(400);
  expect((await call("DELETE", "/api/credentials?provider=nobody")).status).toBe(400);
});
