// The opt-in test against the owner's real Notion (docs/spec/connectors.md,
// "Testing without Notion", package CNM). It runs only with
//   DESK_REAL_NOTION_TEST=1 DESK_REAL_NOTION_HOME=<a DESK_HOME where Notion is connected>
// and only while the desk that uses that home is stopped, because it refreshes
// the saved sign-in once, and Notion revokes the whole grant when a refresh
// token is replayed (audit row CN-6): two programs refreshing is one too many.
// It calls notion-get-self and one notion-search, records every tool's
// annotations and description sizes into DESK_REAL_NOTION_OUT (default: a file
// in the temp folder) for the spec, and writes nothing to Notion unless
// DESK_REAL_NOTION_WRITE=<page id> names a page it may add one child page to.
// Without the switch the normal suite never reaches a real server: the same
// steps run here against the fakes, which is how they are tested.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keptTools } from "../../src/connectors/listing.ts";
import { createMcpClient } from "../../src/connectors/mcp/client.ts";
import { createHttpTransport } from "../../src/connectors/mcp/http.ts";
import type { NetOptions } from "../../src/connectors/net.ts";
import { type AuthContext, authorizeUrl, discoverAuth, exchangeCode, newSecrets, registerClient } from "../../src/connectors/oauth.ts";
import { createConnectorStore } from "../../src/connectors/store.ts";
import { linkSocketPath } from "../../src/http/link.ts";
import { readSettings } from "../../src/settings/file.ts";
import { fakeMcpHttp } from "./fake-mcp.ts";
import { createFakeOAuth, FAKE_ORIGIN } from "./fake-oauth.ts";

type Env = Record<string, string | undefined>;

// Why the real test must not run now, or null. Reads only the switch and the
// home's link socket: a desk answering there is running on this home.
async function whyNotToRun(env: Env): Promise<string | null> {
  if (env.DESK_REAL_NOTION_TEST !== "1") return "DESK_REAL_NOTION_TEST=1 isn't set";
  const home = env.DESK_REAL_NOTION_HOME;
  if (!home) return "DESK_REAL_NOTION_HOME isn't set; name a DESK_HOME where you connected Notion";
  if (!existsSync(join(home, "credentials.json"))) return `${home} has no credentials.json`;
  const desk = await fetch("http://desk/", { unix: linkSocketPath(home), signal: AbortSignal.timeout(1000) }).catch(() => null);
  if (desk) return `a desk is running on ${home}; stop it first, because two programs must never refresh the same sign-in`;
  return null;
}

type Recorded = {
  self: { ok: boolean; chars: number };
  search: { ok: boolean; chars: number };
  refreshed: boolean;
  tools: { name: string; annotations: unknown; descriptionChars: number; schemaChars: number }[];
  leftOut: { mcpName: string; reason: string }[];
  created?: { ok: boolean };
};

type Exercise = { home: string; net: NetOptions; out: string; writePage?: string };

// The whole real run, with the network as a parameter so the fakes can stand
// in. It writes to the saved sign-in only by refreshing it, and to Notion only
// through writePage.
async function exerciseNotion(opts: Exercise): Promise<Recorded> {
  const server = readSettings(join(opts.home, "settings.json")).settings.connectors?.servers?.find((each) => each.id === "notion");
  if (!server?.url) throw new Error("settings.json in that DESK_HOME has no Notion server");
  const ctx: AuthContext = { name: "Notion", net: opts.net };
  const store = createConnectorStore({ home: opts.home, context: () => ctx });
  if (!store.status("notion").connected) throw new Error("Notion isn't connected in that DESK_HOME. Connect it in Settings, Connectors first.");
  const token = (url: string, refused?: string) => store.accessToken("notion", url, refused);
  const client = createMcpClient(createHttpTransport({ url: server.url, net: opts.net, token }));
  const textOf = (result: { content: Record<string, unknown>[] }) => result.content.map((part) => String(part.text ?? "")).join("\n");

  const self = await client.callTool("notion-get-self", {});
  const search = await client.callTool("notion-search", { query: "desk", query_type: "internal" });
  // Once, on the saved sign-in; a call after it proves the rotated token works.
  const hasExpiry = store.status("notion").expiresAt !== null;
  if (hasExpiry) await store.refresh("notion");
  const again = await client.callTool("notion-get-self", {});
  if (again.isError) throw new Error("notion-get-self failed after the refresh");

  const listed = await client.listTools();
  const kept = keptTools(server, listed.tools, store.secrets("notion"));
  const tools = listed.tools.map((tool) => ({
    name: String(tool.name),
    annotations: tool.annotations ?? null,
    descriptionChars: String(tool.description ?? "").length,
    schemaChars: JSON.stringify(tool.inputSchema ?? {}).length,
  }));
  const recorded: Recorded = {
    self: { ok: !self.isError, chars: textOf(self).length },
    search: { ok: !search.isError, chars: textOf(search).length },
    refreshed: hasExpiry,
    tools,
    leftOut: kept.leftOut,
  };
  if (opts.writePage) {
    const page = { properties: { title: "desk connector test" }, content: "Made by desk's real Notion test. Safe to delete." };
    const made = await client.callTool("notion-create-pages", { parent: { page_id: opts.writePage }, pages: [page] });
    recorded.created = { ok: !made.isError };
  }
  writeFileSync(opts.out, `${JSON.stringify(recorded, null, 2)}\n`);
  return recorded;
}

// The real thing: Notion's own URLs, desk's own network rules.
const realProblem = await whyNotToRun(process.env);
const isOn = process.env.DESK_REAL_NOTION_TEST === "1";
test.skipIf(!isOn)(
  "the owner's real Notion: get-self, one search, one refresh, every tool's annotations recorded",
  async () => {
    if (realProblem) throw new Error(realProblem);
    const out = process.env.DESK_REAL_NOTION_OUT ?? join(realpathSync(tmpdir()), "notion-tools.json");
    const net: NetOptions = { localAddress: false, deskPort: 0 };
    const recorded = await exerciseNotion({ home: process.env.DESK_REAL_NOTION_HOME!, net, out, writePage: process.env.DESK_REAL_NOTION_WRITE });
    console.log(`notion-real: ${recorded.tools.length} tools recorded in ${out}`);
    expect(recorded.self.ok).toBe(true);
    expect(recorded.tools.length).toBeGreaterThan(0);
  },
  120_000,
);

// Everything below runs in the normal suite, against the fakes.
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(prefix: string): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  folders.push(made);
  return made;
}

describe("when the real test may run", () => {
  test("not without its switch, and not without a home", async () => {
    expect(await whyNotToRun({})).toBe("DESK_REAL_NOTION_TEST=1 isn't set");
    expect(await whyNotToRun({ DESK_REAL_NOTION_TEST: "true" })).toBe("DESK_REAL_NOTION_TEST=1 isn't set");
    expect(await whyNotToRun({ DESK_REAL_NOTION_TEST: "1" })).toContain("DESK_REAL_NOTION_HOME isn't set");
    const empty = folder("rn-empty-");
    expect(await whyNotToRun({ DESK_REAL_NOTION_TEST: "1", DESK_REAL_NOTION_HOME: empty })).toContain("has no credentials.json");
  });

  test("not while a desk answers on that home's link socket; a stale socket file doesn't count", async () => {
    const home = folder("rn-");
    writeFileSync(join(home, "credentials.json"), "{}");
    const env = { DESK_REAL_NOTION_TEST: "1", DESK_REAL_NOTION_HOME: home };
    expect(await whyNotToRun(env)).toBeNull();
    const running = Bun.serve({ unix: linkSocketPath(home), fetch: () => new Response("no", { status: 404 }) });
    try {
      expect(await whyNotToRun(env)).toContain("a desk is running");
    } finally {
      running.stop(true);
    }
  });
});

// The fake Notion: its sign-in and its MCP server on one origin, as Notion's are.
async function fakeNotion(tools: Record<string, unknown>[], call?: (name: string, args: unknown) => unknown) {
  const home = folder("rn-home-");
  const oauth = createFakeOAuth();
  const mcp = fakeMcpHttp({ tools, call });
  const net: NetOptions = {
    ...oauth.net,
    fetch: (url, init) => {
      const named = new URL(url);
      named.host = new Headers(init.headers).get("host")!;
      return named.pathname === "/mcp" ? mcp.handle(new Request(named, init)) : oauth.handle(new Request(named, init));
    },
  };
  const url = `${FAKE_ORIGIN}/mcp`;
  writeFileSync(join(home, "settings.json"), JSON.stringify({ connectors: { servers: [{ id: "notion", name: "Notion", kind: "remote", url }] } }));
  const ctx: AuthContext = { name: "Notion", net };
  const store = createConnectorStore({ home, context: () => ctx });
  const redirectUri = "http://127.0.0.1:4199/auth/callback";
  const server = await discoverAuth(url, null, ctx);
  const clientId = await registerClient(server, redirectUri, ctx);
  store.saveClient("notion", { resource: server.resource, issuer: server.issuer, clientId, redirectUri, challenge: null });
  const secrets = newSecrets();
  const back = new URL(oauth.approve(await authorizeUrl(server, { clientId, redirectUri, secrets }), "allow"));
  const code = back.searchParams.get("code")!;
  store.saveSignIn("notion", await exchangeCode(server, { code, verifier: secrets.verifier, clientId, redirectUri }, ctx, Date.now()));
  return { home, net, oauth, mcp, out: join(home, "out.json") };
}

const TOOLS = [
  { name: "notion-get-self", description: "Who am I.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "notion-search", description: "Search the workspace.", inputSchema: { type: "object", properties: { query: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "notion-create-pages", description: "Make pages.", inputSchema: { type: "object" }, annotations: { destructiveHint: false } },
];
const calls = (fake: Awaited<ReturnType<typeof fakeNotion>>) => fake.mcp.log.flatMap((entry) => (entry.message?.method === "tools/call" ? [(entry.message.params as { name: string }).name] : []));

describe("the real test's steps, on the fakes", () => {
  test("get-self, a search, one refresh and every tool's annotations and sizes, with no write and no token in the file", async () => {
    const fake = await fakeNotion(TOOLS);
    const recorded = await exerciseNotion({ home: fake.home, net: fake.net, out: fake.out });
    expect(calls(fake)).toEqual(["notion-get-self", "notion-search", "notion-get-self"]);
    const refreshes = fake.oauth.log.filter((entry) => entry.path === "/token" && entry.fields.grant_type === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(recorded.tools).toEqual([
      { name: "notion-get-self", annotations: { readOnlyHint: true }, descriptionChars: 9, schemaChars: 17 },
      { name: "notion-search", annotations: { readOnlyHint: true }, descriptionChars: 21, schemaChars: JSON.stringify(TOOLS[1]!.inputSchema).length },
      { name: "notion-create-pages", annotations: { destructiveHint: false }, descriptionChars: 11, schemaChars: 17 },
    ]);
    const file = readFileSync(fake.out, "utf8");
    expect(JSON.parse(file)).toEqual(recorded);
    expect(file).not.toMatch(/fake-access|fake-refresh|fake-client/);
    expect(readFileSync(join(fake.home, "credentials.json"), "utf8")).toContain("fake-refresh-2");
  });

  test("a page id is the only thing that lets it write, and then it adds one child page under that page", async () => {
    const fake = await fakeNotion(TOOLS);
    await exerciseNotion({ home: fake.home, net: fake.net, out: fake.out, writePage: "page-123" });
    const create = fake.mcp.log.find((entry) => (entry.message?.params as { name?: string } | undefined)?.name === "notion-create-pages");
    expect(create?.message?.params).toMatchObject({ name: "notion-create-pages", arguments: { parent: { page_id: "page-123" }, pages: [{ properties: { title: "desk connector test" } }] } });
    expect(calls(fake).filter((name) => name === "notion-create-pages")).toHaveLength(1);
  });

  test("a server that isn't connected stops it before any request", async () => {
    const home = folder("rn-none-");
    writeFileSync(join(home, "settings.json"), JSON.stringify({ connectors: { servers: [{ id: "notion", name: "Notion", kind: "remote", url: `${FAKE_ORIGIN}/mcp` }] } }));
    const net: NetOptions = { localAddress: false, deskPort: 0, fetch: () => Promise.reject(new Error("no request may be made")) };
    await expect(exerciseNotion({ home, net, out: join(home, "out.json") })).rejects.toThrow("Notion isn't connected in that DESK_HOME");
  });
});
