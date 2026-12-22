// doctor's lines for the ACP agents (docs/spec/acp.md, decision 10): one per
// agent, from running its own version and signed-in checks inside the
// sandbox policy its chats run under. desk never reads an agent's credentials:
// the signed-in check is the agent's own status command, and only its exit
// code is read, never what it prints. With --agents, each agent that is on is
// also started, through the same sessions a chat uses, and timed to ready.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { Check } from "../cli/doctor.ts";
import { config } from "../config.ts";
import { sandboxedSpawn, threadTempDir } from "../sandbox/index.ts";
import { builtinAgents } from "./index.ts";
import { agentEnv, agentPolicy, caCertificates, NETWORK_ENV, networkEnv, proxiesWithCredentials, PROXY_URL_ENV, type AgentProfile, type Found } from "./profile.ts";
import { createAgentSessions } from "./sessions.ts";
import type { AgentBackend } from "./turn.ts";

const CHECK_TIMEOUT_MS = 10_000;
// Issue #52 measured 19 s to ready for Kiro at its worst.
const START_TIMEOUT_MS = 60_000;
const VERSION_OUTPUT_KEPT = 4096;
const PIPE_WAIT_MS = 200;

export type AgentCheckOptions = {
  agents?: AgentBackend[];
  fakeModel?: boolean;
  // Each start costs about 500 MB, so only `desk doctor --agents` asks for it.
  // main.ts, a guard rail, passes doctor no flags; parseArgs has already
  // refused --agents anywhere but after doctor.
  start?: boolean;
  timeoutMs?: number;
  startTimeoutMs?: number;
};

// Under the fake model no real agent runs (decision 6), so only the agents
// that are on get a line: a dev desk's fake agent, marked as the picker marks it.
export async function checkAgents(options: AgentCheckOptions = {}): Promise<Check[]> {
  const fakeModel = options.fakeModel ?? config.forceFakeLlm;
  const agents = options.agents ?? builtinAgents({ fakeModel });
  const start = options.start ?? process.argv.includes("--agents");
  const checks: Check[] = [];
  let anyOn = false;
  for (const agent of agents) {
    const state = agent.state();
    if (fakeModel && !state.on) continue;
    anyOn ||= state.on;
    const check = await checkAgent(agent.profile, state, options.timeoutMs ?? CHECK_TIMEOUT_MS);
    if (agent.profile.id === "fake") check.detail = `Test agent; ${check.detail}`;
    checks.push(check);
    if (start && state.found) checks.push(await checkStart(agent.profile, state.found, options.startTimeoutMs ?? START_TIMEOUT_MS));
  }
  const hasNetworkEnv = NETWORK_ENV.some((variable) => process.env[variable]);
  if (start && anyOn && hasNetworkEnv) checks.push(checkNetwork());
  return checks;
}

// The proxy and CA settings agents get (profile.ts, networkEnv), by name
// only: a proxy URL can hold a password. A line only where some are set, as
// behind a corporate network.
function checkNetwork(): Check {
  const name = "Agent network";
  const { certificates, refused } = caCertificates();
  const passed = [...Object.keys(networkEnv()), ...Object.keys(certificates)];
  const detail = passed.length > 0 ? `passes ${passed.join(", ")} to agents` : "passes none of the network settings to agents";
  const fixes: string[] = [];
  if (refused.length > 0) {
    fixes.push(`point ${refused.join(", ")} at the CA file itself, by its full path, outside desk's data folder: desk found no certificate there to give agents.`);
  }
  const withCredentials = proxiesWithCredentials();
  if (withCredentials.length > 0) {
    fixes.push(`desk doesn't pass ${withCredentials.join(", ")}: a proxy URL with a user or password stays out of process environments, where other programs can read it. Use a proxy address without one, if your network has one.`);
  }
  // macOS's profile closes localhost to every sandboxed process (seatbelt.ts).
  const proxyOnThisMac = process.platform === "darwin" && PROXY_URL_ENV.some((variable) => isOnThisMachine(process.env[variable]));
  if (proxyOnThisMac) {
    fixes.push("a proxy is on this Mac, which desk's sandbox keeps closed to agents; use its network address if it has one.");
  }
  if (fixes.length === 0) return { name, ok: true, detail };
  return { name, ok: true, detail, fix: fixes.join(" ") };
}

function isOnThisMachine(proxy: string | undefined): boolean {
  if (!proxy) return false;
  const host = URL.parse(proxy.includes("://") ? proxy : `http://${proxy}`)?.hostname ?? "";
  return host === "localhost" || host.startsWith("127.") || host === "[::1]" || host === "0.0.0.0";
}

// A problem with an agent the owner switched on is a warning, not a failure:
// desk runs without it. So each line is ok, and a fix says what to do.
async function checkAgent(profile: AgentProfile, state: { on: boolean; found?: Found; missing?: string }, timeoutMs: number): Promise<Check> {
  const name = profile.name;
  if (!state.on) {
    const why = profile.personalOnly ? "personal use only; turn on in Settings, Agents" : "turn on in Settings, Agents";
    return { name, ok: true, detail: `off (${why})` };
  }
  const found = state.found;
  if (!found) {
    const adapter = profile.program[0];
    const missing = state.missing ?? adapter;
    // Claude Agent's adapter found without the claude it runs.
    if (missing !== adapter) return { name, ok: true, detail: `${adapter} found, but ${missing} isn't found`, fix: `install ${missing}.` };
    const fix = `install ${adapter} and sign in in a terminal, or turn ${name} off in Settings, Agents.`;
    return { name, ok: true, detail: "on, but not found", fix };
  }
  // Codex's sign-in belongs to codex, beside the adapter: a bare name means it wasn't on PATH.
  const status = profile.status(found);
  if (!isAbsolute(status[0]!)) {
    return { name, ok: true, detail: `${basename(found.program)} found, but ${status[0]} isn't on PATH`, fix: `install ${status[0]}.` };
  }
  try {
    const [version, signedIn] = await Promise.all([versionOf(profile, found, timeoutMs), runInAgentSandbox(status, profile, found, timeoutMs)]);
    const minVersion = profile.minVersion;
    const isOld = version.number !== undefined && minVersion !== undefined && Bun.semver.order(version.number, minVersion) < 0;
    if (isOld) return { name, ok: true, detail: `${version.text}, older than ${minVersion}`, fix: `update it to ${minVersion} or later.` };
    if (signedIn.timedOut) {
      const command = [profile.checkName ?? basename(status[0]!), ...status.slice(1)].join(" ");
      return { name, ok: true, detail: `${version.text}; its sign-in check didn't answer in ${timeoutMs / 1000} s`, fix: `run \`${command}\` in a terminal to see why.` };
    }
    const signIn = profile.signIn.charAt(0).toLowerCase() + profile.signIn.slice(1);
    if (signedIn.code !== 0) return { name, ok: true, detail: `${version.text}, not signed in`, fix: signIn };
    return { name, ok: true, detail: `${version.text}, signed in` };
  } catch (err) {
    return { name, ok: true, detail: `found, but its checks couldn't run in the sandbox: ${(err as Error).message}`, fix: "see the sandbox line above." };
  }
}

// Only the version number is kept from what the program prints.
async function versionOf(profile: AgentProfile, found: Found, timeoutMs: number): Promise<{ text: string; number?: string }> {
  const argv = profile.version(found);
  const label = profile.checkName ?? basename(argv[0]!);
  if (!isAbsolute(argv[0]!)) return { text: `${label} (version unknown)` };
  const ran = await runInAgentSandbox(argv, profile, found, timeoutMs, true);
  const number = ran.code === 0 ? ran.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0] : undefined;
  return number ? { text: `${label} ${number}`, number } : { text: `${label} (version unknown)` };
}

type Ran = { code: number | null; stdout: string; timedOut: boolean };

// In a temp folder of its own, with the agent's policy and environment, as
// its chats run it (agentPolicy makes the agent's missing state folders, as a
// chat's start would). stdout is kept only when asked for; the rest is drained.
async function runInAgentSandbox(argv: string[], profile: AgentProfile, found: Found, timeoutMs: number, keepStdout = false): Promise<Ran> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-check-")));
  try {
    const workspace = join(base, "ws");
    const temp = join(base, "tmp");
    for (const folder of [workspace, temp]) mkdirSync(folder);
    const policy = agentPolicy(profile, found, workspace, temp);
    const signal = AbortSignal.timeout(timeoutMs);
    const child = sandboxedSpawn(argv, policy, { cwd: workspace, env: agentEnv(profile, found, temp), signal });
    let stdout = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (text: string) => {
      if (keepStdout) stdout = (stdout + text).slice(0, VERSION_OUTPUT_KEPT);
    });
    child.stderr!.resume();
    // The exit ends the wait, not "close": a child the check detached can
    // hold its pipes open long after it exits, as in process.ts. The pipes
    // get a moment to drain, then desk closes its ends.
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", async (exitCode) => {
        await Promise.race([new Promise((closed) => child.once("close", closed)), Bun.sleep(PIPE_WAIT_MS)]);
        child.stdout!.destroy();
        child.stderr!.destroy();
        resolve(exitCode);
      });
    });
    return { code, stdout, timedOut: signal.aborted };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// initialize, the sign-in check and session/new, through the sessions a chat uses.
async function checkStart(profile: AgentProfile, found: Found, timeoutMs: number): Promise<Check> {
  const name = `${profile.name} start`;
  const thread = `doctor-${profile.id}-${process.pid}`;
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-start-")));
  const sessions = createAgentSessions({ maxLive: 1 });
  const began = performance.now();
  try {
    await sessions.run({ thread, workspace, profile, found, hadTurns: false }, async () => {}, { signal: AbortSignal.timeout(timeoutMs) });
    const seconds = (performance.now() - began) / 1000;
    return { name, ok: true, detail: `ready in ${seconds.toFixed(1)} s` };
  } catch (err) {
    const isTimeout = (err as Error).name === "AbortError";
    return { name, ok: false, detail: isTimeout ? `not ready in ${timeoutMs / 1000} s` : (err as Error).message };
  } finally {
    sessions.stopAll();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(threadTempDir(thread), { recursive: true, force: true });
  }
}
