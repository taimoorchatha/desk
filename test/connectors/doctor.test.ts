// doctor's connector lines (docs/spec/connectors.md, decision 12, package CNM):
// one per server, no token printed, no refresh, no request to a server, and a
// start of each local server only with --connectors.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { checkConnectors } from "../../src/connectors/doctor.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { runDesk, tempHome } from "../cli/run.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const FAKE = join(import.meta.dir, "fake-mcp.ts");
const NOW = 1_800_000_000_000;
const PUBLIC = async () => ["93.184.216.34"];
const PRIVATE = async () => ["10.0.0.5"];
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const ACCESS = "secret-access-token-1";
const REFRESH = "secret-refresh-token-1";
const homes: string[] = [];
const ids: string[] = [];
const savedHome = process.env.HOME;

beforeAll(() => {
  // The sandbox hides ~/.desk*, so the fake home keeps the real one out of the test.
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-cd-home-")));
});

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(process.env.HOME!, { recursive: true, force: true });
  process.env.HOME = savedHome;
  for (const id of ids) rmSync(join(realpathSync(tmpdir()), `desk-connector-${id}`), { recursive: true, force: true });
});

type Server = Record<string, unknown>;
function deskHome(servers: Server[], files: Record<string, unknown> = {}): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-cd-")));
  homes.push(home);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ connectors: { servers } }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(home, name), JSON.stringify(content), { mode: 0o600 });
  return home;
}

const notion = { id: "notion", name: "Notion", kind: "remote", url: "https://mcp.notion.com/mcp" };
function signedIn(expiresAt: number, extra: Record<string, unknown> = {}) {
  const tokens = { access: ACCESS, refresh: REFRESH, expiresAt: new Date(expiresAt).toISOString(), scopes: ["default"] };
  const entry = { resource: notion.url, issuer: "https://mcp.notion.com", clientId: "cid-secret", redirectUri: "http://127.0.0.1:4141/auth/callback", workspace: "Acme", tokens, ...extra };
  return { connectors: { notion: entry } };
}
const nineOfSixtyEight = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`tool-${index}`, { description: "", inputSchema: {} }]));

test("no servers means no lines", async () => {
  expect(await checkConnectors({ home: deskHome([]) })).toEqual([]);
});

test("a connected server shows its workspace, its tools and how long its token lasts, and no secret", async () => {
  const home = deskHome([notion], { "credentials.json": signedIn(NOW + 7 * 3_600_000), "connector-tools.json": { notion: nineOfSixtyEight } });
  const before = readFileSync(join(home, "credentials.json"), "utf8");
  const [line, ...rest] = await checkConnectors({ home, now: NOW, resolve: PUBLIC });
  expect(rest).toEqual([]);
  expect(line).toEqual({ name: "Notion", ok: true, detail: "connected (Acme), 9 tools, token valid for 7 h" });
  const printed = JSON.stringify(line);
  for (const secret of [ACCESS, REFRESH, "cid-secret"]) expect(printed).not.toContain(secret);
  expect(readFileSync(join(home, "credentials.json"), "utf8")).toBe(before);
});

test("tools the owner turned off are counted as off", async () => {
  const off = { ...notion, toolsOff: ["tool-0", "tool-1"] };
  const home = deskHome([off], { "credentials.json": signedIn(NOW + 7 * 3_600_000), "connector-tools.json": { notion: nineOfSixtyEight } });
  const [line] = await checkConnectors({ home, now: NOW, resolve: PUBLIC });
  expect(line!.detail).toBe("connected (Acme), 7 of 9 tools on, token valid for 7 h");
});

test("an expired token is left for the running desk to renew: doctor never refreshes", async () => {
  const home = deskHome([notion], { "credentials.json": signedIn(NOW - 60_000) });
  const before = readFileSync(join(home, "credentials.json"), "utf8");
  // No fetch is given and none can be made to a server, so a refresh attempt would throw or hang here.
  const [line] = await checkConnectors({ home, now: NOW, resolve: PUBLIC });
  expect(line).toEqual({ name: "Notion", ok: true, detail: "connected (Acme), no tools listed yet, the token has expired; desk renews it when it runs" });
  expect(readFileSync(join(home, "credentials.json"), "utf8")).toBe(before);
});

test("a server with no sign-in says so and where to connect", async () => {
  const [line] = await checkConnectors({ home: deskHome([notion]), resolve: PUBLIC });
  expect(line).toEqual({ name: "Notion", ok: true, detail: "not connected", fix: "connect Notion in Settings, Connectors." });
});

test("an address on this machine is refused until the owner allows it for that server", async () => {
  const wiki = { id: "wiki", name: "Wiki", kind: "remote", url: "https://wiki.example/mcp" };
  const refused = await checkConnectors({ home: deskHome([wiki]), resolve: PRIVATE });
  expect(refused).toEqual([
    { name: "Wiki", ok: true, detail: "refused, that address is on this machine or a private network", fix: "allow local addresses for this server in Guard rails." },
  ]);
  const permissions = { connectors: { wiki: { localAddress: true } }, rules: [] };
  const allowed = await checkConnectors({ home: deskHome([wiki], { "permissions.json": permissions }), resolve: PRIVATE });
  expect(allowed[0]!.detail).toBe("not connected");
});

test("a broken permissions.json loosens nothing", async () => {
  const wiki = { id: "wiki", name: "Wiki", kind: "remote", url: "https://wiki.example/mcp" };
  const home = deskHome([wiki]);
  writeFileSync(join(home, "permissions.json"), "{ not json");
  const [line] = await checkConnectors({ home, resolve: PRIVATE });
  expect(line!.detail).toStartWith("refused, ");
});

test("a host name that doesn't resolve is said plainly", async () => {
  const [line] = await checkConnectors({ home: deskHome([notion]), resolve: async () => [] });
  expect(line).toEqual({ name: "Notion", ok: true, detail: "its address can't be found just now", fix: "check the address in Settings, Connectors." });
});

test("a local server shows its network setting and the tools it had when last started", async () => {
  const notes = { id: "notes", name: "Notes", kind: "local", command: ["notes-server"] };
  const tools = { notes: Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`t${index}`, {}])) };
  const off = await checkConnectors({ home: deskHome([notes], { "connector-tools.json": tools }) });
  expect(off).toEqual([{ name: "Notes", ok: true, detail: "local, network off, 11 tools when last started" }]);
  const permissions = { connectors: { notes: { network: true } }, rules: [] };
  const on = await checkConnectors({ home: deskHome([notes], { "permissions.json": permissions }) });
  expect(on[0]!.detail).toBe("local, network on, no tools listed yet when last started");
});

test("a server turned off is said to be off, and nothing of it is started or looked up", async () => {
  const notes = { id: "notes", name: "Notes", kind: "local", command: ["does-not-exist"], on: false };
  const wiki = { id: "wiki", name: "Wiki", kind: "remote", url: "https://wiki.example/mcp", on: false };
  const lines = await checkConnectors({ home: deskHome([notes, wiki]), start: true, resolve: PRIVATE });
  expect(lines.map((line) => line.detail)).toEqual(["off (turn on in Settings, Connectors)", "off (turn on in Settings, Connectors)"]);
});

test.skipIf(noSandbox)("--connectors starts each local server in the sandbox and times its tool list; without it nothing starts", async () => {
  const id = `cd${process.pid}`;
  ids.push(id);
  const fake = { id, name: "Fake", kind: "local", command: [process.execPath, FAKE, "--stdio"] };
  const broken = { id: `${id}b`, name: "Broken", kind: "local", command: ["does-not-exist-anywhere"] };
  ids.push(broken.id);
  const home = deskHome([fake, broken]);
  const quiet = await checkConnectors({ home, start: false });
  expect(quiet.map((line) => line.name)).toEqual(["Fake", "Broken"]);
  const lines = await checkConnectors({ home, start: true });
  expect(lines.map((line) => line.name)).toEqual(["Fake", "Fake start", "Broken", "Broken start"]);
  expect(lines[1]!.ok).toBe(true);
  expect(lines[1]!.detail).toMatch(/^started, \d+ tools in \d+\.\d s$/);
  expect(lines[3]).toEqual({ name: "Broken start", ok: false, detail: "does-not-exist-anywhere wasn't found. Install it first and give its path." });
});

test.skipIf(noSandbox)("a server that fails with its own secret on stderr is shown without it", async () => {
  const id = `cs${process.pid}`;
  ids.push(id);
  const script = "console.error('bad key ' + process.env.NOTES_KEY); process.exit(3)";
  const notes = { id, name: "Notes", kind: "local", command: [process.execPath, "-e", script], secretEnv: ["NOTES_KEY"] };
  const home = deskHome([notes], { "credentials.json": { connectors: { [id]: { env: { NOTES_KEY: "hunter2-secret" } } } } });
  const [, start] = await checkConnectors({ home, start: true });
  expect(start!.ok).toBe(false);
  expect(start!.detail).toContain("exited (code 3): bad key [key]");
  expect(JSON.stringify(start)).not.toContain("hunter2-secret");
});

test.skipIf(noSandbox)("a secret that crosses the 500-character cut of the last stderr line is shown without its first half", async () => {
  const id = `cc${process.pid}`;
  ids.push(id);
  const secret = "hunter2-SECRET-abcdefghijklmnop";
  // local.ts cuts the line at 500 characters before doctor scrubs, so the key starts at 485 and ends past the cut.
  const script = "console.error('x'.repeat(480) + ' key=' + process.env.NOTES_KEY); process.exit(3)";
  const notes = { id, name: "Notes", kind: "local", command: [process.execPath, "-e", script], secretEnv: ["NOTES_KEY"] };
  const home = deskHome([notes], { "credentials.json": { connectors: { [id]: { env: { NOTES_KEY: secret } } } } });
  const [, start] = await checkConnectors({ home, start: true });
  expect(start!.ok).toBe(false);
  expect(start!.detail).toContain("exited (code 3)");
  expect(start!.detail).toEndWith(" key=[key]");
  expect(start!.detail).not.toContain("hunter2");
});

test.skipIf(noSandbox)("a start that doesn't answer in time is a failure naming the time", async () => {
  const id = `ct${process.pid}`;
  ids.push(id);
  const slow = { id, name: "Slow", kind: "local", command: [process.execPath, "-e", "setTimeout(() => {}, 20000)"] };
  const lines = await checkConnectors({ home: deskHome([slow]), start: true, startTimeoutMs: 1500 });
  expect(lines.at(-1)).toEqual({ name: "Slow start", ok: false, detail: "not ready in 1.5 s" });
});

test("--connectors goes only with doctor", () => {
  expect(parseArgs(["doctor", "--connectors"])).toEqual({ action: "doctor", connectors: true });
  expect(parseArgs(["--connectors"])).toBe("--connectors goes only with doctor");
  expect(parseArgs(["link", "--connectors"])).toBe("--connectors goes only with doctor");
});

test("desk doctor prints a line for each connector server, between the agents and the port", () => {
  const { base, env } = tempHome();
  try {
    mkdirSync(env.DESK_HOME!, { recursive: true, mode: 0o700 });
    const notes = { id: "notes", name: "Notes", kind: "local", command: ["notes-server"] };
    writeFileSync(join(env.DESK_HOME!, "settings.json"), JSON.stringify({ connectors: { servers: [notes] } }));
    const run = runDesk(["doctor", "--json", "--port", "47999"], env);
    const names = (JSON.parse(run.stdout) as { name: string }[]).map((check) => check.name);
    expect(names.indexOf("Notes")).toBe(names.indexOf("port") - 1);
    expect(run.stdout).toContain("local, network off, no tools listed yet when last started");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 40_000);
