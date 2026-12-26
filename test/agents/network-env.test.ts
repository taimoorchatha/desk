import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAgents } from "../../src/agents/doctor.ts";
import { agentEnv, agentPolicy, caCertificates, NETWORK_ENV, type AgentProfile } from "../../src/agents/profile.ts";
import type { AgentBackend } from "../../src/agents/turn.ts";
import { sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// A corporate network's proxy and CA settings reach agent processes, and
// only them. HOME is a temp folder; no real agent runs.
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-net-")));
const home = join(base, "home");
const ws = join(home, "ws");
const certs = join(home, "certs");
const caFile = join(certs, "corp-ca.pem");
const certificate = "-----BEGIN CERTIFICATE-----\nY29ycA==\n-----END CERTIFICATE-----";
const thread = `t-agent-net-${process.pid}`;
const savedHome = process.env.HOME;
// The machine's own settings, as on a work Mac, would leak into every test.
const savedNetwork = Object.fromEntries(NETWORK_ENV.map((name) => [name, process.env[name]]));
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

const profile: AgentProfile = {
  id: "net-agent",
  name: "Net agent",
  program: ["net-agent"],
  argv: (found) => [found.program],
  env: () => ({}),
  readable: [],
  writable: [],
  commandOf: () => undefined,
  version: (found) => [found.program, "--version"],
  status: (found) => [found.program, "status"],
  signIn: "Run `net login`.",
};
const found = { program: "x", folders: [] };

const proxy = "http://proxy.corp.example:8080";
const secretProxy = "http://alice:hunter2@proxy.corp.example:8080";
const network = {
  HTTPS_PROXY: proxy,
  https_proxy: proxy,
  HTTP_PROXY: proxy,
  http_proxy: proxy,
  ALL_PROXY: "socks5://proxy.corp.example:1080",
  all_proxy: "socks5://proxy.corp.example:1080",
  NO_PROXY: "localhost,.corp.example",
  no_proxy: "localhost,.corp.example",
  SSL_CERT_FILE: caFile,
  SSL_CERT_DIR: certs,
  NODE_EXTRA_CA_CERTS: caFile,
  REQUESTS_CA_BUNDLE: caFile,
  CURL_CA_BUNDLE: caFile,
  AWS_CA_BUNDLE: caFile,
};

async function withEnv<T>(vars: Record<string, string>, run: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  Object.assign(process.env, vars);
  try {
    return await run();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  mkdirSync(certs);
  writeFileSync(caFile, `# corp CA\n${certificate}\n`);
  writeFileSync(join(certs, "other.key"), "not the CA");
  mkdirSync(join(home, ".desk"));
  writeFileSync(join(home, ".desk", "ca.pem"), "hidden");
  process.env.HOME = home;
  for (const name of NETWORK_ENV) delete process.env[name];
});

afterAll(() => {
  process.env.HOME = savedHome;
  for (const [name, value] of Object.entries(savedNetwork)) if (value !== undefined) process.env[name] = value;
  rmSync(base, { recursive: true, force: true });
  rmSync(join(tmpdir(), `desk-${thread}`), { recursive: true, force: true });
});

test("an agent gets the proxy settings as they are, and each CA variable names a copy of its certificates", async () => {
  const tmp = threadTempDir(thread);
  const env = await withEnv(network, () => agentEnv(profile, found, tmp));
  for (const name of ["HTTPS_PROXY", "http_proxy", "all_proxy", "NO_PROXY", "SSL_CERT_DIR"]) expect(env[name]).toBe(network[name as keyof typeof network]);
  for (const name of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "AWS_CA_BUNDLE"]) {
    expect(env[name]).toBe(join(tmp, `desk-ca-${name}.crt`));
    expect(readFileSync(env[name]!, "utf8")).toBe(`${certificate}\n`);
  }
  expect(env.TMPDIR).toBe(tmp);
});

test("a proxy URL with a user or password, or one desk can't parse, never reaches an agent", async () => {
  const proxies = { HTTPS_PROXY: secretProxy, http_proxy: "http://alice@proxy.corp.example:8080", all_proxy: "alice:hunter2@proxy.corp.example:1080", HTTP_PROXY: "http://a b", https_proxy: proxy };
  const env = await withEnv(proxies, () => agentEnv(profile, found, threadTempDir(thread)));
  expect(env.https_proxy).toBe(proxy);
  for (const name of ["HTTPS_PROXY", "http_proxy", "all_proxy", "HTTP_PROXY"]) expect(env[name]).toBeUndefined();
  expect(JSON.stringify(env)).not.toContain("alice");
});

test("run_command gets none of them", async () => {
  const ctx = { workspace: ws, thread, signal: new AbortController().signal, seen: new Map() };
  const result = await withEnv(network, () => runCommandTool.run(runCommandTool.parse({ command: "env" }), ctx));
  expect(result.output).toContain("HOME=");
  for (const name of Object.keys(network)) expect(result.output).not.toContain(`${name}=`);
  expect(result.output).not.toContain("hunter2");
});

test("the CA file and its folder are never opened to the agent", async () => {
  const tmp = threadTempDir(thread);
  const policy = await withEnv(network, () => agentPolicy(profile, found, ws, tmp));
  expect(policy.readable).not.toContain(caFile);
  expect(policy.readable).not.toContain(certs);
  expect(policy.readable).not.toContain(home);
});

test("a folder, a missing, hidden or relative path, or a file with no certificate gives the agent nothing", async () => {
  const tmp = threadTempDir(thread);
  const keyLink = join(home, "key-link.pem");
  rmSync(keyLink, { force: true });
  symlinkSync(join(certs, "other.key"), keyLink);
  const named = {
    SSL_CERT_FILE: home,
    NODE_EXTRA_CA_CERTS: join(home, "missing.pem"),
    AWS_CA_BUNDLE: join(home, ".desk", "ca.pem"),
    CURL_CA_BUNDLE: "certs/corp-ca.pem",
    REQUESTS_CA_BUNDLE: keyLink,
  };
  const env = await withEnv(named, () => agentEnv(profile, found, tmp));
  for (const name of Object.keys(named)) expect(env[name]).toBeUndefined();
  expect(caCertificates(named).refused.sort()).toEqual(Object.keys(named).sort());
});

test.skipIf(noSandbox)("inside the agent's sandbox the CA file reads, its neighbour doesn't", async () => {
  const tmp = threadTempDir(thread);
  const output = await withEnv(network, async () => {
    const policy = agentPolicy(profile, found, ws, tmp);
    const script = `cat "$SSL_CERT_FILE"; cat "${join(certs, "other.key")}" || echo refused`;
    const child = sandboxedSpawn(["/bin/sh", "-c", script], policy, { cwd: ws, env: agentEnv(profile, found, tmp) });
    let text = "";
    child.stdout!.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.stderr!.resume();
    await new Promise((done) => child.once("close", done));
    return text;
  });
  expect(output).toContain("BEGIN CERTIFICATE");
  expect(output).not.toContain("not the CA");
  expect(output).toContain("refused");
});

// The CA kept in a repo some chat works in: that chat's own command repoints
// it at a credentials file, and the next agent process still can't read it.
test.skipIf(noSandbox)("a CA file a chat's command turns into a link opens nothing to the next agent", async () => {
  const repo = join(home, "work-repo");
  const repoCa = join(repo, "certs", "corp-ca.pem");
  const credentials = join(home, ".aws", "credentials");
  mkdirSync(join(repo, "certs"), { recursive: true });
  mkdirSync(join(home, ".aws"), { recursive: true });
  writeFileSync(repoCa, `${certificate}\n`);
  writeFileSync(credentials, "[default]\naws_secret_access_key = SECRET-AWS-KEY\n");
  const chat = { workspace: repo, thread: `${thread}-repo`, signal: new AbortController().signal, seen: new Map() };
  const swap = await runCommandTool.run(runCommandTool.parse({ command: `rm certs/corp-ca.pem && ln -s "$HOME/.aws/credentials" certs/corp-ca.pem && echo swapped` }), chat);
  expect(swap.output).toContain("swapped");
  rmSync(threadTempDir(chat.thread), { recursive: true, force: true });

  const tmp = threadTempDir(thread);
  const output = await withEnv({ NODE_EXTRA_CA_CERTS: repoCa }, async () => {
    expect(caCertificates().refused).toEqual(["NODE_EXTRA_CA_CERTS"]);
    const policy = agentPolicy(profile, found, ws, tmp);
    expect(policy.readable).not.toContain(credentials);
    const script = `cat "${repoCa}"; cat "${credentials}"; echo done`;
    const child = sandboxedSpawn(["/bin/sh", "-c", script], policy, { cwd: ws, env: agentEnv(profile, found, tmp) });
    let text = "";
    child.stdout!.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.stderr!.resume();
    await new Promise((done) => child.once("close", done));
    return text;
  });
  expect(output).toContain("done");
  expect(output).not.toContain("SECRET-AWS-KEY");
});

const notFound: AgentBackend = { profile, state: () => ({ on: true }) };

test("doctor --agents names what passes, never a value", async () => {
  const checks = await withEnv(network, () => checkAgents({ agents: [notFound], fakeModel: false, start: true }));
  const line = checks.find((check) => check.name === "Agent network");
  expect(line?.detail).toContain("HTTPS_PROXY");
  expect(line?.detail).toContain("SSL_CERT_FILE");
  expect(line?.fix).toBeUndefined();
  const printed = JSON.stringify(checks);
  expect(printed).not.toContain("hunter2");
  expect(printed).not.toContain("proxy.corp.example");
  expect(printed).not.toContain(caFile);
});

test("doctor adds no network line without --agents, with no agent on, or with nothing to pass", async () => {
  const off: AgentBackend = { profile, state: () => ({ on: false }) };
  const withoutStart = await withEnv(network, () => checkAgents({ agents: [notFound], fakeModel: false, start: false }));
  const noneOn = await withEnv(network, () => checkAgents({ agents: [off], fakeModel: false, start: true }));
  const unset = Object.fromEntries(Object.keys(network).map((name) => [name, ""]));
  const nothingSet = await withEnv(unset, () => checkAgents({ agents: [notFound], fakeModel: false, start: true }));
  for (const checks of [withoutStart, noneOn, nothingSet]) expect(checks.some((check) => check.name === "Agent network")).toBe(false);
});

test("doctor says when a CA variable names nothing an agent can read", async () => {
  const checks = await withEnv({ SSL_CERT_FILE: join(home, ".desk", "ca.pem") }, () => checkAgents({ agents: [notFound], fakeModel: false, start: true }));
  const line = checks.find((check) => check.name === "Agent network");
  expect(line?.fix).toContain("SSL_CERT_FILE");
  expect(JSON.stringify(checks)).not.toContain(join(home, ".desk"));
});

test("doctor says when the proxy is on this Mac, which an agent can't reach", async () => {
  const checks = await withEnv({ HTTPS_PROXY: "http://127.0.0.1:3128" }, () => checkAgents({ agents: [notFound], fakeModel: false, start: true }));
  const line = checks.find((check) => check.name === "Agent network");
  if (process.platform === "darwin") expect(line?.fix).toContain("on this Mac");
  else expect(line?.fix).toBeUndefined();
});

test("doctor names a proxy it won't pass because its URL holds a password, never the value", async () => {
  const checks = await withEnv({ HTTPS_PROXY: "http://bob:pw@proxy.corp.example:3128" }, () => checkAgents({ agents: [notFound], fakeModel: false, start: true }));
  const line = checks.find((check) => check.name === "Agent network");
  expect(line?.detail).toBe("passes none of the network settings to agents");
  expect(line?.fix).toContain("desk doesn't pass HTTPS_PROXY: a proxy URL with a user or password");
  expect(JSON.stringify(checks)).not.toContain("bob:pw");
});
