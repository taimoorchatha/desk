import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAgents } from "../../src/agents/doctor.ts";
import { agentEnv, agentPolicy, NETWORK_ENV, type AgentProfile } from "../../src/agents/profile.ts";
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

const secretProxy = "http://alice:hunter2@proxy.corp.example:8080";
const network = {
  HTTPS_PROXY: secretProxy,
  https_proxy: secretProxy,
  HTTP_PROXY: secretProxy,
  http_proxy: secretProxy,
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
  writeFileSync(caFile, "-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----\n");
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

test("an agent gets the proxy and CA settings, upper and lower case", async () => {
  const env = await withEnv(network, () => agentEnv(profile, found, "/the/temp"));
  for (const [name, value] of Object.entries(network)) expect(env[name]).toBe(value);
  expect(env.TMPDIR).toBe("/the/temp");
});

test("run_command gets none of them", async () => {
  const ctx = { workspace: ws, thread, signal: new AbortController().signal, seen: new Map() };
  const result = await withEnv(network, () => runCommandTool.run(runCommandTool.parse({ command: "env" }), ctx));
  expect(result.output).toContain("HOME=");
  for (const name of Object.keys(network)) expect(result.output).not.toContain(`${name}=`);
  expect(result.output).not.toContain("hunter2");
});

test("a CA file becomes readable to the agent, never its folder", async () => {
  const tmp = threadTempDir(thread);
  const policy = await withEnv(network, () => agentPolicy(profile, found, ws, tmp));
  expect(policy.readable).toContain(caFile);
  expect(policy.readable).not.toContain(certs);
  expect(policy.readable).not.toContain(home);
});

test("a variable naming a folder, a missing file or a hidden one opens nothing", async () => {
  const tmp = threadTempDir(thread);
  const named = { SSL_CERT_FILE: home, NODE_EXTRA_CA_CERTS: join(home, "missing.pem"), AWS_CA_BUNDLE: join(home, ".desk", "ca.pem"), CURL_CA_BUNDLE: "certs/corp-ca.pem" };
  const without = agentPolicy(profile, found, ws, tmp);
  const policy = await withEnv(named, () => agentPolicy(profile, found, ws, tmp));
  expect(policy.readable).toEqual(without.readable);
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
  const checks = await withEnv({ HTTPS_PROXY: "http://bob:pw@127.0.0.1:3128" }, () => checkAgents({ agents: [notFound], fakeModel: false, start: true }));
  const line = checks.find((check) => check.name === "Agent network");
  if (process.platform === "darwin") expect(line?.fix).toContain("on this Mac");
  else expect(line?.fix).toBeUndefined();
  expect(JSON.stringify(checks)).not.toContain("bob:pw");
});
