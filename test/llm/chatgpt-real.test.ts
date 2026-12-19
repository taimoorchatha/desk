// The cases docs/spec/chatgpt.md (decision 10) says must pass on the real
// ChatGPT route: a tool loop in one namespace on two models, an effort change,
// usage, one refresh, and a sign-out that revokes. It uses the owner's plan, so
// it runs only with DESK_REAL_CHATGPT_TEST=1 and DESK_REAL_CHATGPT_HOME set to
// a DESK_HOME where the owner has signed in, and only while no desk runs on
// that home: a second refresher would spend the rotated refresh token and sign
// that desk out. The last test signs the home out, so it needs
// DESK_REAL_CHATGPT_SIGNOUT=1 as well.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkSocketPath } from "../../src/http/link.ts";
import { discover, ISSUER, refreshTokens } from "../../src/llm/chatgpt/oauth.ts";
import { createChatGptSession } from "../../src/llm/chatgpt/session.ts";
import { readSavedFile } from "../../src/llm/connection.ts";
import { CHATGPT_ADDRESS } from "../../src/llm/endpoints.ts";
import { PROFILES } from "../../src/llm/openai/profiles.ts";
import { toResponsesBody } from "../../src/llm/openai/request.ts";
import { readSse } from "../../src/llm/openai/sse.ts";
import type { Effort, LlmRequest } from "../../src/types.ts";

const home = process.env.DESK_REAL_CHATGPT_HOME ?? "";
const enabled = process.env.DESK_REAL_CHATGPT_TEST === "1" && home !== "";
const mayRevoke = enabled && process.env.DESK_REAL_CHATGPT_SIGNOUT === "1";
const LOOP_MODELS = ["gpt-6.1-sol", "gpt-6.2-sol"];

// A desk with this data folder answers on its link socket (a GET there is a 404 and mints nothing).
export async function deskIsRunning(dataFolder: string): Promise<boolean> {
  const answer = await fetch("http://desk/", { unix: linkSocketPath(dataFolder), signal: AbortSignal.timeout(2000) }).catch(() => null);
  return answer !== null;
}

test("a data folder whose link socket answers counts as a running desk", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-chatgpt-real-")));
  expect(await deskIsRunning(folder)).toBe(false);
  const server = Bun.serve({ unix: linkSocketPath(folder), fetch: () => new Response("", { status: 404 }) });
  expect(await deskIsRunning(folder)).toBe(true);
  server.stop(true);
});

if (enabled && (await deskIsRunning(home))) {
  throw new Error(`a desk is running on ${home}. Stop it first: a second refresher would sign it out.`);
}

const fetchIt = (url: string, init: RequestInit) => fetch(url, init);
const session = createChatGptSession({ home, issuer: ISSUER, fetch: fetchIt });
const deskTools = [{ name: "read_file", description: "Read a file", input_schema: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] } }];
const toolFacts = { efforts: ["low", "medium", "high"] as Effort[] };

type Reply = { output: any[]; usage?: { input_tokens?: number; output_tokens?: number }; input_transformations?: unknown[] };

// One request built the way desk builds it, answered by the real route.
async function ask(model: string, messages: LlmRequest["messages"]): Promise<Reply> {
  const request: LlmRequest = { model, effort: "medium", system: "Use tools when asked. Be brief.", messages, tools: deskTools, maxTokens: 4000 };
  const { body } = toResponsesBody(request, PROFILES.chatgpt, toolFacts);
  const token = await session.accessToken();
  const res = await fetch(`${CHATGPT_ADDRESS}/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${model}: ChatGPT answered ${res.status}: ${(await res.text()).slice(0, 300).split(token).join("[token]")}`);
  for await (const sse of readSse(res.body!)) {
    const event = JSON.parse(sse.data);
    if (event.type === "response.completed") return event.response;
    if (event.type === "response.failed") throw new Error(`${model}: ${JSON.stringify(event.response?.error).split(token).join("[token]")}`);
  }
  throw new Error(`${model}: the stream ended before response.completed`);
}

const user = (text: string) => ({ role: "user" as const, content: text });

for (const model of LOOP_MODELS) {
  test.skipIf(!enabled)(`${model}: a tool loop in one namespace comes back bare-named, with usage and no input transformation`, async () => {
    const first = await ask(model, [user("Call read_file with path README.md, then tell me its first line.")]);
    const call = first.output.find((item) => item.type === "function_call");
    expect(call).toBeDefined();
    expect(call.namespace).toBe("desk");
    expect(call.name).toBe("read_file");
    expect(first.usage?.input_tokens).toBeGreaterThan(0);

    // The reply goes back as stored, and the result carries no namespace.
    const result = { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: call.call_id, content: "# desk\nA self-hosted AI agent workspace." }] };
    const second = await ask(model, [user("Call read_file with path README.md, then tell me its first line."), { role: "assistant", content: first.output } as any, result]);
    expect(second.output.some((item) => item.type === "message")).toBe(true);
    expect(first.input_transformations ?? []).toEqual([]);
    expect(second.input_transformations ?? []).toEqual([]);
  }, 300_000);
}

test.skipIf(!enabled)("whether the route takes a configuration_update item, which decides takesEffortMessages", async () => {
  const messages = [user("Say hi."), { role: "system", content: [], output_config: { effort: "low" } }, user("Say hi again.")] as LlmRequest["messages"];
  const taken = await ask("gpt-6.2-sol", messages).then(() => true, (err: Error) => (err.message.includes("answered 400") ? false : Promise.reject(err)));
  console.log(`ChatGPT ${taken ? "takes" : "refuses"} a configuration_update item`);
  expect(typeof taken).toBe("boolean");
}, 120_000);

test.skipIf(!enabled)("one refresh gives a new access token and keeps the sign-in", async () => {
  const before = await session.accessToken();
  const after = await session.refresh();
  expect(after).not.toBe(before);
  expect(session.status()).toMatchObject({ signedIn: true, planUse: true });
}, 60_000);

test.skipIf(!mayRevoke)("sign-out revokes the refresh token, after which a refresh with it is refused", async () => {
  const saved = readSavedFile(home).saved.chatgpt as { clientId: string; tokens: { refresh: string } };
  expect((await session.signOut()).confirmed).toBe(true);
  expect(session.status().signedIn).toBe(false);
  const found = await discover(ISSUER, fetchIt);
  await expect(refreshTokens(found, fetchIt, { refreshToken: saved.tokens.refresh, clientId: saved.clientId }, Date.now())).rejects.toThrow();
}, 60_000);
