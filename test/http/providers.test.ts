// The providers routes, registered through createCredentialRoutes: presets,
// Refresh, and looking for local servers only when asked.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { useFakeHome } from "../llm/fake-api.ts";
import { startDesk } from "./server.ts";

let fake: ReturnType<typeof useFakeHome>;
let desk: ReturnType<typeof startDesk>;
let asked: string[];

// Ollama answers on its usual port; nothing else does.
const fetchStub = (async (input: string) => {
  asked.push(String(input));
  if (String(input) === "http://127.0.0.1:11434/v1/models") return Response.json({ data: [{ id: "qwen3" }] });
  throw new Error("connect refused");
}) as any;

function start(opts: { forceFake?: boolean; endpoints?: object[]; signedIn?: boolean } = {}) {
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints: opts.endpoints ?? [] }));
  const connection = createConnection({ home: fake.home, env: {}, forceFake: opts.forceFake ?? false, fetch: fetchStub });
  desk = startDesk({ signedIn: opts.signedIn, extraRoutes: (guard) => createCredentialRoutes({ guard, connection }) });
}
const post = (path: string) => fetch(`http://${desk.host}${path}`, { method: "POST", headers: { ...desk.headers, "content-type": "application/json" }, body: "{}" });

beforeEach(() => {
  fake = useFakeHome();
  asked = [];
});
afterEach(() => {
  desk.stop();
  fake.restore();
});

test("the presets say what each kind needs and are all untested, and endpoints show hasKey, never a key", async () => {
  start({ endpoints: [{ id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1" }] });
  const body = await (await desk.api("/api/providers")).json();

  expect(body.presets.find((preset: any) => preset.kind === "openai")).toEqual({ kind: "openai", name: "OpenAI", address: "https://api.openai.com/v1", key: "required", untested: true });
  expect(body.presets.every((preset: any) => preset.untested)).toBe(true);
  expect(body.endpoints).toMatchObject([{ id: "ollama", hasKey: false }]);
  expect(JSON.stringify(body)).not.toContain("apiKey");
});

test("Refresh reads every list again", async () => {
  start({ endpoints: [{ id: "ollama", name: "Ollama", kind: "vllm", baseUrl: "http://127.0.0.1:11434/v1" }] });
  const first = await (await post("/api/providers/refresh")).json();
  await desk.api("/api/models");
  const listings = () => asked.filter((url) => url.endsWith("/v1/models")).length;
  const before = listings();
  await post("/api/providers/refresh");

  expect(first.map((model: any) => model.id)).toEqual(["qwen3"]);
  expect(listings()).toBe(before + 1);
});

test("looking for local servers finds a running Ollama, skips one already added, and asks nothing before it is asked", async () => {
  start();
  expect(asked).toEqual([]);
  expect(await (await post("/api/providers/local")).json()).toEqual({ found: [{ kind: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" }] });
  desk.stop();

  start({ endpoints: [{ id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1" }] });
  expect(await (await post("/api/providers/local")).json()).toEqual({ found: [] });
});

test("under DESK_LLM=fake nothing is looked for, and a signed-out request is refused", async () => {
  start({ forceFake: true });
  asked = [];
  expect(await (await post("/api/providers/local")).json()).toEqual({ found: [] });
  expect(asked).toEqual([]);
  desk.stop();

  start({ signedIn: false });
  expect((await desk.api("/api/providers")).status).not.toBe(200);
  expect((await post("/api/providers/refresh")).status).not.toBe(200);
});

test("ChatGPT is offered to Add, with its fixed address and no key", async () => {
  start();
  const body = await (await desk.api("/api/providers")).json();
  expect(body.presets.find((preset: any) => preset.kind === "chatgpt")).toEqual({ kind: "chatgpt", name: "ChatGPT", address: "https://api.openai.com/v1", key: "signin", untested: true });
});
