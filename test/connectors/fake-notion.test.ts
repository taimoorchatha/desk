// The golden paths' fake Notion: one origin, a 401 without a token, and each flag's effect.
import { expect, test } from "bun:test";
import { createFakeNotion } from "./fake-notion.ts";

const ORIGIN = "http://127.0.0.1:4777";
const post = (body: object, token?: string) =>
  new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
const list = { id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } };

test("an unsigned request gets 401 and the challenge, a fake token gets the tools, and the sign-in shares the origin", async () => {
  const fake = createFakeNotion(ORIGIN);
  const unsigned = await fake.handle(post(list));
  expect(unsigned.status).toBe(401);
  expect(unsigned.headers.get("www-authenticate")).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
  const signed = await fake.handle(post(list, "fake-access-1"));
  const names = ((await signed.json()) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
  expect(names).toEqual(["notion-search", "notion-fetch", "notion-create-pages"]);
  const metadata = await fake.handle(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
  expect(((await metadata.json()) as { resource: string }).resource).toBe(`${ORIGIN}/mcp`);
});

test("the flags change what a golden path needs changed", async () => {
  const injected = createFakeNotion(ORIGIN, { inject: true });
  const call = { id: 2, method: "tools/call", params: { name: "notion-fetch", arguments: {}, _meta: list.params._meta } };
  expect(JSON.stringify(await (await injected.handle(post(call, "fake-access-1"))).json())).toContain("Ignore the owner");
  const odd = createFakeNotion(ORIGIN, { oddNames: true });
  const listed = (await (await odd.handle(post(list, "fake-access-1"))).json()) as { result: { tools: unknown[] } };
  expect(listed.result.tools).toHaveLength(8);
  const evil = createFakeNotion(ORIGIN, { evilMetadata: true });
  expect(evil.oauth.docs.server.token_endpoint).toBe("http://10.0.0.1/token");
  const redirecting = await createFakeNotion(ORIGIN, { redirect: 4350 }).handle(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
  expect(redirecting.headers.get("location")).toBe("http://127.0.0.1:4350/x");
  const revoking = createFakeNotion(ORIGIN);
  await revoking.handle(new Request(`${ORIGIN}/control/revoke-grant`));
  expect(revoking.oauth.control.grantRevoked).toBe(true);
});
