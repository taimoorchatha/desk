// `desk doctor`: checks that this machine can run desk, one line per check,
// and says how to fix each failure. It changes nothing.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SYSTEM_PATH } from "../checkpoints/git.ts";
import { config } from "../config.ts";
import { linkSocketPath } from "../http/link.ts";
import type { Connection } from "../llm/connection.ts";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn } from "../sandbox/index.ts";
import type { Llm } from "../types.ts";

export type Check = { name: string; ok: boolean; detail: string; fix?: string };

const MIN_BUN = "1.4.5";
const MODEL_FIX = "put ANTHROPIC_API_KEY in ~/.env, run `ant auth login`, or connect a model in the browser.";

export function formatCheck(check: Check): string {
  const fix = check.fix ? `. To fix: ${check.fix}` : "";
  return `${check.ok ? "ok  " : "FAIL"}  ${check.name}: ${check.detail}${fix}`;
}

// A real command in the sandbox: it must run, write its workspace, and fail to read a hidden file.
export async function checkSandbox(): Promise<Check> {
  const name = "sandbox";
  if (config.unsandboxed) return { name, ok: false, detail: "off, because DESK_UNSANDBOXED=1 is set", fix: "start desk without DESK_UNSANDBOXED." };
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-doctor-")));
  try {
    const workspace = join(base, "ws");
    const temp = join(base, "tmp");
    const hidden = join(base, "hidden");
    for (const folder of [workspace, temp, hidden]) mkdirSync(folder);
    writeFileSync(join(hidden, "secret"), "SECRET");
    const policy = defaultPolicy(workspace, temp, false);
    policy.hidden.push(hidden);
    const argv = ["/bin/sh", "-c", 'cat "$1" 2>/dev/null; echo ran > probe && cat probe', "sh", join(hidden, "secret")];
    const child = sandboxedSpawn(argv, policy, { cwd: workspace, env: { PATH: "/usr/bin:/bin" } });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => (stdout += chunk));
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (stdout === "ran\n") return { name, ok: true, detail: `${sandboxAvailable()} confined a test command` };
    if (stdout.includes("SECRET")) return { name, ok: false, detail: "a test command could read a hidden file" };
    return { name, ok: false, detail: `a test command failed in the sandbox: ${(stderr || stdout).trim()}` };
  } catch (err) {
    return { name, ok: false, detail: (err as Error).message };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// null means DESK_LLM=fake.
export async function checkModel(llm: Llm | null, timeoutMs = 10_000): Promise<Check> {
  const name = "model";
  if (!llm) return { name, ok: true, detail: "DESK_LLM=fake, so replies are canned" };
  let timer: Timer | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs);
  });
  try {
    const models = await Promise.race([llm.listModels(), timedOut]);
    return { name, ok: true, detail: `the credentials work (${models.length} models)` };
  } catch (err) {
    return { name, ok: false, detail: `listing models failed: ${(err as Error).message}`, fix: MODEL_FIX };
  } finally {
    clearTimeout(timer);
  }
}

// Tries the credentials in the order desk starts with, so a key saved from the
// browser counts. The first that works has its models listed; with none, the
// detail gives each one's refusal.
export async function checkCredentials(connection: Connection): Promise<Check> {
  const reason = await connection.connect();
  if (connection.status().llm === "anthropic") return checkModel(connection.llm);
  return { name: "model", ok: false, detail: `no credentials work: ${reason}`, fix: MODEL_FIX };
}

// A compiled desk runs the Bun built into it, so there is nothing on the
// machine to check; its modules live under /$bunfs/.
export function checkBun(moduleDir = import.meta.dir): Check {
  const version = process.versions.bun!;
  const isCompiled = moduleDir.startsWith("/$bunfs/");
  if (isCompiled) return { name: "bun", ok: true, detail: `built in (${version})` };
  const isNewEnough = Bun.semver.order(version, MIN_BUN) >= 0;
  if (isNewEnough) return { name: "bun", ok: true, detail: version };
  return { name: "bun", ok: false, detail: `${version} is older than ${MIN_BUN}`, fix: "run `bun upgrade`." };
}

export function checkRipgrep(PATH = process.env.PATH ?? ""): Check {
  const path = Bun.which("rg", { PATH });
  if (path) return { name: "ripgrep", ok: true, detail: path };
  const fix = "install ripgrep (brew install ripgrep, or apt install ripgrep).";
  return { name: "ripgrep", ok: false, detail: "rg isn't on PATH, so search uses a slower scan", fix };
}

// Checkpoints run git only from fixed system folders, never from PATH.
export function checkGit(searchPath = SYSTEM_PATH): Check {
  const path = Bun.which("git", { PATH: searchPath });
  if (path) return { name: "git", ok: true, detail: path };
  const fix = "install git (xcode-select --install on macOS, or apt install git).";
  return { name: "git", ok: false, detail: `git isn't in ${searchPath}, so checkpoints and rewind fail`, fix };
}

// Free, or already serving this DESK_HOME's desk. A desk's guard answers a
// request with no session with 401; it is this home's desk only if the home's
// link socket answers too (a GET there is a 404 and mints no link).
export async function checkPort(port: number, home: string): Promise<Check> {
  const name = "port";
  const isFree = await new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
  if (isFree) return { name, ok: true, detail: `${port} is free` };
  const answer = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
  const looksLikeDesk = answer?.status === 401 && (await answer.text()) === "Unauthorized";
  if (!looksLikeDesk) {
    return { name, ok: false, detail: `${port} is in use by another program`, fix: "start desk with --port and a free port number." };
  }
  const ownDesk = await fetch("http://desk/", { unix: linkSocketPath(home), signal: AbortSignal.timeout(2000) }).catch(() => null);
  if (ownDesk) return { name, ok: true, detail: `desk is already running on ${port}` };
  return { name, ok: false, detail: `another desk (data in a different folder) is serving ${port}`, fix: "pick another port with --port." };
}

// DESK_HOME holds the session table and the setup code, so only the owner may read it.
export function checkDataFolder(home: string): Check {
  const name = "data folder";
  if (!existsSync(home)) return { name, ok: true, detail: `${home} will be made at the first start, readable only by you` };
  const stat = statSync(home);
  if (stat.uid !== process.getuid?.()) {
    return { name, ok: false, detail: `${home} belongs to another user`, fix: "give it back to your user, or set DESK_HOME to a folder of your own." };
  }
  const isPrivate = (stat.mode & 0o077) === 0;
  if (!isPrivate) return { name, ok: false, detail: `${home} can be read by other users`, fix: `run \`chmod 700 ${home}\`.` };
  return { name, ok: true, detail: `${home} is readable only by you` };
}

// The default leaves room for the event log, checkpoints and a model's builds to grow.
export function checkDiskSpace(home: string, minFreeGb = 1): Check {
  let folder = home;
  while (!existsSync(folder)) folder = dirname(folder);
  const disk = statfsSync(folder);
  const freeGb = (disk.bavail * disk.bsize) / 1e9;
  const detail = `${freeGb.toFixed(1)} GB free for ${home}`;
  if (freeGb >= minFreeGb) return { name: "disk space", ok: true, detail };
  return { name: "disk space", ok: false, detail, fix: `free up space; desk wants at least ${minFreeGb} GB.` };
}

// A null connection means DESK_LLM=fake.
export async function doctor(settings: { connection: Connection | null; home: string; port: number }): Promise<Check[]> {
  return [
    await checkSandbox(),
    settings.connection ? await checkCredentials(settings.connection) : await checkModel(null),
    await checkPort(settings.port, settings.home),
    checkDataFolder(settings.home),
    checkBun(),
    checkRipgrep(),
    checkGit(),
    checkDiskSpace(settings.home),
  ];
}
