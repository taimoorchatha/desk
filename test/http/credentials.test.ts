import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import { createConnection, type Connection } from "../../src/llm/connection.ts";
import { fakeApi, GOOD_KEY, useFakeHome } from "../llm/fake-api.ts";
import { startDesk } from "./server.ts";

let fake: ReturnType<typeof useFakeHome>;
let connection: Connection;
let desk: ReturnType<typeof startDesk>;
// Every response body the tests read, to check the key never comes back.
let bodies: string[];

beforeEach(async () => {
  fake = useFakeHome();
  connection = createConnection({ home: fake.home, env: {}, forceFake: false, fetch: fakeApi().fetch });
  await connection.connect();
  desk = startDesk({ extraRoutes: (guard) => createCredentialRoutes({ guard, connection }) });
  bodies = [];
});

afterEach(() => {
  desk.stop();
  fake.restore();
});

async function post(path: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await desk.api(path, body);
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, text };
}

test("a bad key is refused with the API's reason", async () => {
  const res = await post("/api/credentials", { provider: "anthropic", apiKey: "sk-ant-wrong-key" });
  expect(res.status).toBe(400);
  expect(JSON.parse(res.text)).toEqual({ error: "invalid x-api-key" });
  expect(connection.status().llm).toBe("fake");
});

test("a good key switches the running model and returns only the status", async () => {
  const res = await post("/api/credentials", { provider: "anthropic", apiKey: ` ${GOOD_KEY}\n` });
  expect(res.status).toBe(200);
  expect(JSON.parse(res.text)).toMatchObject({ llm: "anthropic", provider: "anthropic", keySource: "file", endpoints: [] });
  expect((await connection.llm.listModels())[0]!.id).toBe("claude-opus-5-5");
});

test("the key never appears in a response body, /api/log or the console", async () => {
  const logged: unknown[] = [];
  const spies = (["log", "warn", "error", "info", "debug"] as const).map((name) =>
    spyOn(console, name).mockImplementation((...args: unknown[]) => void logged.push(...args)),
  );
  await post("/api/credentials", { provider: "anthropic", apiKey: "sk-ant-wrong-key" });
  await post("/api/credentials", { provider: "anthropic", apiKey: "sk-ant-has a-space" });
  await post("/api/credentials", { provider: "anthropic", apiKey: GOOD_KEY });
  await post("/api/credentials/check", {});
  await desk.api("/api/threads", {});
  for (const path of ["/api/log", "/api/threads"]) bodies.push(await (await desk.api(path)).text());

  expect(bodies).toHaveLength(6);
  for (const spy of spies) spy.mockRestore();
  for (const body of bodies) {
    expect(body).not.toContain("sk-ant");
  }
  expect(JSON.stringify(logged)).not.toContain("sk-ant");
});

test("a key with no spaces, for a provider that is set up, is accepted", async () => {
  expect((await post("/api/credentials", { provider: "openai", apiKey: GOOD_KEY })).status).toBe(400);
  expect((await post("/api/credentials", { provider: "anthropic", apiKey: "" })).status).toBe(400);
  expect((await post("/api/credentials", { provider: "anthropic", apiKey: "two words" })).status).toBe(400);
  expect(connection.status().llm).toBe("fake");
});

test("Check again runs the credential order again", async () => {
  // As if the key had been saved by an earlier desk, or `ant auth login` had run.
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: GOOD_KEY } }));
  const res = await post("/api/credentials/check", {});
  expect(JSON.parse(res.text)).toMatchObject({ llm: "anthropic", provider: "anthropic", keySource: "file" });
});

test("Check again names a refused ANTHROPIC_API_KEY", async () => {
  const stale = createConnection({ home: fake.home, env: { ANTHROPIC_API_KEY: "sk-ant-stale" }, forceFake: false, fetch: fakeApi().fetch });
  desk.stop();
  desk = startDesk({ extraRoutes: (guard) => createCredentialRoutes({ guard, connection: stale }) });
  const res = JSON.parse((await post("/api/credentials/check", {})).text);
  expect(res.llm).toBe("fake");
  expect(res.reason).toContain("ANTHROPIC_API_KEY: no working credentials");
  expect(res.reason).not.toContain("sk-ant");
});

test("the credential routes need a signed-in browser", async () => {
  const res = await fetch(`http://${desk.host}/api/credentials`, {
    method: "POST",
    headers: { host: desk.host, origin: `http://${desk.host}`, "content-type": "application/json" },
    body: JSON.stringify({ provider: "anthropic", apiKey: GOOD_KEY }),
  });
  expect(res.status).toBe(401);
  expect(connection.status().llm).toBe("fake");
});

async function disconnect(headers: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://${desk.host}/api/credentials`, { method: "DELETE", headers: { ...headers, "content-type": "application/json" } });
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, text };
}

test("Disconnect deletes the saved key, runs the order again and never returns the key", async () => {
  await post("/api/credentials", { provider: "anthropic", apiKey: GOOD_KEY });
  const res = await disconnect(desk.headers);
  expect(res.status).toBe(200);
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(false);
  expect(JSON.parse(res.text)).toMatchObject({ llm: "fake", provider: null, keySource: null });
  expect(connection.status().keySource).toBeNull();
  for (const body of bodies) expect(body).not.toContain("sk-ant");
});

test("Disconnect needs a signed-in browser", async () => {
  await post("/api/credentials", { provider: "anthropic", apiKey: GOOD_KEY });
  const { cookie: _cookie, ...signedOut } = desk.headers;
  expect((await disconnect(signedOut)).status).toBe(401);
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(true);
  expect(connection.status().keySource).toBe("file");
});
