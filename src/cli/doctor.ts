// `desk doctor`: checks that this machine can run desk, one line per check,
// and says how to fix each failure. It changes nothing.
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CHROMIUM_VERSION, chromiumPath } from "../browser/install.ts";
import { SYSTEM_PATH } from "../checkpoints/git.ts";
import { config } from "../config.ts";
import { linkSocketPath } from "../http/link.ts";
import { fetchModelServer } from "../http/local-fetch.ts";
import { ISSUER, PLAN_SCOPE } from "../llm/chatgpt/oauth.ts";
import { type Connection, type EndpointStatus, readSavedFile } from "../llm/connection.ts";
import { isLoopbackHost } from "../llm/endpoints.ts";
import { PROFILES } from "../llm/openai/profiles.ts";
import { cleanOutput } from "../machines/ssh.ts";
import { browserPolicy, defaultPolicy, sandboxAvailable, sandboxedSpawn, workspaceProblem } from "../sandbox/index.ts";
import { smallEnv } from "../sandbox/small-env.ts";
import { serviceStatus, thisHost } from "../service/index.ts";
import type { Llm } from "../types.ts";

export type Check = { name: string; ok: boolean; detail: string; fix?: string };

const MIN_BUN = "1.4.5";

// A compiled desk runs from /$bunfs/ and is built never to read ~/.env; only
// `bun run dev` in a checkout loads it.
export function isCompiled(moduleDir: string): boolean {
  return moduleDir.startsWith("/$bunfs/");
}

export function modelFix(moduleDir = import.meta.dir): string {
  const ways = "start desk and paste a key on the connect screen, export ANTHROPIC_API_KEY in the shell that starts desk";
  if (isCompiled(moduleDir)) return `${ways}, or run \`ant auth login\`.`;
  return `${ways}, put it in ~/.env, or run \`ant auth login\`.`;
}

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
    return { name, ok: false, detail: `listing models failed: ${(err as Error).message}`, fix: modelFix() };
  } finally {
    clearTimeout(timer);
  }
}

// Tries the credentials in the order desk starts with, so a key saved from the
// browser counts. The first that works has its models listed; with none, the
// detail gives each one's refusal. Doctor never renews the ChatGPT sign-in:
// only the running desk does (docs/spec/chatgpt.md, decision 6).
export async function checkCredentials(connection: Connection): Promise<Check> {
  const reason = await connection.connect({ renews: false });
  if (connection.status().llm === "anthropic") return checkModel(connection.llm);
  // The SDK's words for "no key and no `ant` sign-in" are long and say neither.
  const plainReason = reason.replace(/(no working credentials: )?Could not resolve authentication method[^;]*/g, "not signed in");
  // Someone who runs only a local model has no Claude credentials, and that isn't
  // a failure. A key or sign-in that exists but is refused still is, providers or not.
  const hasEndpoints = connection.status().endpoints.length > 0;
  const noCredentialsAtAll = plainReason === "the ant profile: not signed in";
  if (hasEndpoints && noCredentialsAtAll) return { name: "model", ok: true, detail: "no Claude credentials; chats use the model providers below" };
  return { name: "model", ok: false, detail: `no credentials work: ${plainReason}`, fix: modelFix() };
}

const FIX_PROVIDER = "check the provider in Settings, Model providers.";

// reachable, has the key it needs (named by where it is kept, never shown), and
// lists models. The first problem is the line, so each fix is one thing to do.
async function checkEndpoint(connection: Connection, endpoint: EndpointStatus, models: { provider?: string }[]): Promise<Check> {
  const name = `provider ${endpoint.name}`;
  const needsKey = PROFILES[endpoint.kind].key === "required";
  if (needsKey && !endpoint.hasKey) {
    return { name, ok: false, detail: `no key for ${endpoint.baseUrl}`, fix: "paste the key in Settings, Model providers." };
  }
  const answer = await connection.checkEndpoint(endpoint.id);
  if (answer !== "ok") return { name, ok: false, detail: answer, fix: FIX_PROVIDER };
  const listed = models.filter((model) => model.provider === endpoint.id).length;
  if (listed === 0) return { name, ok: false, detail: `${new URL(endpoint.baseUrl).host} answers, but lists no models`, fix: FIX_PROVIDER };
  const key = endpoint.hasKey ? `, key held in ${endpoint.keySource === "env" ? "the environment" : "credentials.json"}` : "";
  return { name, ok: true, detail: `${new URL(endpoint.baseUrl).host} answers${key}, ${listed} models` };
}

const MIN_OLLAMA_CONTEXT = 64_000;
const runningModels = z.looseObject({ models: z.array(z.looseObject({ name: z.string(), context_length: z.number().optional() })) });

// A model loaded with little context may have the system prompt and the tool
// list cut off without a word (providers.md, decision 7), so this is a failure.
async function checkOllamaContext(endpoint: EndpointStatus, fetchIt: typeof fetchModelServer): Promise<Check> {
  const name = `provider ${endpoint.name} context`;
  try {
    const res = await fetchIt(`${endpoint.baseUrl.replace(/\/v1$/, "")}/api/ps`, { redirect: "error", signal: AbortSignal.timeout(3000) });
    const loaded = runningModels.parse(await res.json()).models;
    const known = loaded.filter((model) => model.context_length !== undefined);
    const small = known.filter((model) => model.context_length! < MIN_OLLAMA_CONTEXT);
    if (small.length > 0) {
      const detail = small.map((model) => `${model.name} has ${model.context_length} tokens`).join(", ");
      return { name, ok: false, detail, fix: "set OLLAMA_CONTEXT_LENGTH=64000 (or more) and restart Ollama." };
    }
    if (known.length === 0) return { name, ok: true, detail: "no model is loaded, so its context can't be read yet" };
    return { name, ok: true, detail: `each loaded model has ${MIN_OLLAMA_CONTEXT} tokens or more` };
  } catch {
    return { name, ok: true, detail: "Ollama didn't say how much context is loaded" };
  }
}

// L-4 (docs/security/audit.md): on Linux the sandbox shares the network with a
// command that has network on, so it can reach a model server on this machine.
export function checkLocalServerExposure(endpoints: EndpointStatus[], platform = process.platform): Check | null {
  const local = endpoints.filter((endpoint) => isLoopbackHost(new URL(endpoint.baseUrl).hostname));
  if (platform !== "linux" || local.length === 0) return null;
  const hosts = local.map((endpoint) => new URL(endpoint.baseUrl).host).join(", ");
  const detail = `a command run with the network on can reach ${hosts}; Ollama has no sign-in, so it could pull, delete or run models (L-4 in SECURITY.md)`;
  return { name: "local model servers", ok: true, detail };
}

// One line per endpoint, which doctor reads from settings.json as the browser does.
export async function checkEndpoints(connection: Connection, fetchIt = fetchModelServer, platform = process.platform): Promise<Check[]> {
  // ChatGPT has no address or key to check; checkChatGpt reads its sign-in.
  const endpoints = connection.status().endpoints.filter((endpoint) => endpoint.kind !== "chatgpt");
  if (endpoints.length === 0) return [];
  // A failing Claude list must not hide a working endpoint's models.
  const models = await connection.llm.listModels().catch(() => []);
  const checks: Check[] = [];
  for (const endpoint of endpoints) {
    const check = await checkEndpoint(connection, endpoint, models);
    checks.push(check);
    if (check.ok && endpoint.kind === "ollama") checks.push(await checkOllamaContext(endpoint, fetchIt));
  }
  const exposure = checkLocalServerExposure(endpoints, platform);
  return exposure ? [...checks, exposure] : checks;
}

const savedChatGpt = z.looseObject({
  issuer: z.string(),
  tokens: z.looseObject({ access: z.string(), expiresAt: z.string(), scopes: z.array(z.string()) }).optional(),
});
const ON_DEMAND_MS = 60_000;

// One line for the ChatGPT sign-in, read from credentials.json and never
// refreshed: only the running desk may refresh, because a second refresher
// spends the refresh token and signs desk out (docs/spec/chatgpt.md, decision 6).
// No token, email or client id is printed. Under DESK_CHATGPT_FAKE the
// connection's issuer and address are the dev fake's: the line says "Test
// server" and never lists models at OpenAI's address.
export async function checkChatGpt(
  connection: Connection,
  home: string,
  fetchIt = fetchModelServer,
  now = Date.now(),
  server = { issuer: connection.chatgpt.issuer, address: connection.chatgpt.address },
): Promise<Check> {
  const name = server.issuer === ISSUER ? "ChatGPT" : "ChatGPT (Test server)";
  if (!connection.status().endpoints.some((endpoint) => endpoint.kind === "chatgpt")) return { name, ok: true, detail: "not set up" };
  const saved = savedChatGpt.safeParse(readSavedFile(home).saved.chatgpt);
  const tokens = saved.success && saved.data.issuer === server.issuer ? saved.data.tokens : undefined;
  if (!tokens) return { name, ok: false, detail: "the sign-in has ended", fix: "sign in again in Settings, Model providers." };
  if (!tokens.scopes.includes(PLAN_SCOPE)) {
    return { name, ok: false, detail: "signed in, but plan use wasn't allowed", fix: "continue with ChatGPT again in Settings, Model providers." };
  }
  const msLeft = Date.parse(tokens.expiresAt) - now;
  const isFresh = msLeft > ON_DEMAND_MS;
  if (!isFresh) return { name, ok: true, detail: "signed in, plan use allowed; desk renews the token when it runs" };
  const renews = `token renews in ${Math.round(msLeft / 60_000)} min`;
  try {
    const res = await fetchIt(`${server.address}/models`, { headers: { authorization: `Bearer ${tokens.access}` }, redirect: "error", signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { name, ok: false, detail: `signed in, but ChatGPT answered ${res.status} to the model list`, fix: "continue with ChatGPT again in Settings, Model providers." };
    const listed = z.looseObject({ models: z.array(z.looseObject({ visibility: z.string().optional() })) }).parse(await res.json()).models;
    return { name, ok: true, detail: `signed in, plan use allowed, ${listed.filter((model) => model.visibility === "list").length} models, ${renews}` };
  } catch {
    return { name, ok: true, detail: `signed in, plan use allowed, ${renews}; the model list couldn't be read just now` };
  }
}

// A compiled desk runs the Bun built into it, so there is nothing on the
// machine to check.
export function checkBun(moduleDir = import.meta.dir): Check {
  const version = process.versions.bun!;
  if (isCompiled(moduleDir)) return { name: "bun", ok: true, detail: `built in (${version})` };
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

// Debian and Ubuntu packages for the libraries the headless shell links, keyed
// by the library's name before ".so". These are the Ubuntu 22.04 and Debian 12
// names; newer releases use T64_PACKAGES for six of them.
const BROWSER_PACKAGES: Record<string, string> = {
  "libasound": "libasound2",
  "libatk-1.0": "libatk1.0-0",
  "libatk-bridge-2.0": "libatk-bridge2.0-0",
  "libatspi": "libatspi2.0-0",
  "libcairo": "libcairo2",
  "libcups": "libcups2",
  "libdbus-1": "libdbus-1-3",
  "libdrm": "libdrm2",
  "libexpat": "libexpat1",
  "libgbm": "libgbm1",
  "libglib-2.0": "libglib2.0-0",
  "libnspr4": "libnspr4",
  "libnss3": "libnss3",
  "libpango-1.0": "libpango-1.0-0",
  "libX11": "libx11-6",
  "libxcb": "libxcb1",
  "libXcomposite": "libxcomposite1",
  "libXdamage": "libxdamage1",
  "libXext": "libxext6",
  "libXfixes": "libxfixes3",
  "libxkbcommon": "libxkbcommon0",
  "libXrandr": "libxrandr2",
};

// Ubuntu 24.04 and later, and Debian 13 and later, renamed these with a t64
// suffix (Playwright's own table agrees). apt refuses the old names there:
// libasound2 is a virtual package with two providers.
const T64_PACKAGES: Record<string, string> = {
  "libasound": "libasound2t64",
  "libatk-1.0": "libatk1.0-0t64",
  "libatk-bridge-2.0": "libatk-bridge2.0-0t64",
  "libatspi": "libatspi2.0-0t64",
  "libcups": "libcups2t64",
  "libglib-2.0": "libglib2.0-0t64",
};

export function usesT64Names(osRelease: string): boolean {
  const id = osRelease.match(/^ID=("?)(\w+)\1$/m)?.[2];
  const version = Number(osRelease.match(/^VERSION_ID="?([\d.]+)"?$/m)?.[1]);
  if (id === "ubuntu") return version >= 24.04;
  if (id === "debian") return version >= 13;
  return false;
}

function readOsRelease(): string {
  try {
    return readFileSync("/etc/os-release", "utf8");
  } catch {
    return "";
  }
}

// ldd reads a binary that was downloaded, so it runs in the sandbox with the
// browsers folder readable, like the browser itself.
export async function lddInSandbox(binary: string): Promise<string> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-doctor-")));
  try {
    const workspace = join(base, "ws");
    const temp = join(base, "tmp");
    for (const folder of [workspace, temp]) mkdirSync(folder);
    const policy = browserPolicy(defaultPolicy(workspace, temp, false), []);
    const child = sandboxedSpawn(["/usr/bin/ldd", binary], policy, { cwd: workspace, env: { PATH: "/usr/bin:/bin" } });
    let stdout = "";
    child.stdout!.on("data", (chunk) => (stdout += chunk));
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return stdout;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// Not installed is fine: the browser tools are optional and off until the owner
// installs Chromium. On Linux the installed one also needs system libraries;
// desk prints the apt line and never runs sudo (docs/spec/browser.md).
export async function checkBrowser(ldd = lddInSandbox, platform = process.platform, osRelease = readOsRelease): Promise<Check> {
  const name = "browser";
  const binary = chromiumPath();
  if (!binary) return { name, ok: true, detail: "not installed, so the browser tools are off; install it in Settings, Browser" };
  const installedDetail = `Chromium ${CHROMIUM_VERSION} is installed`;
  if (platform !== "linux") return { name, ok: true, detail: installedDetail };
  let output: string;
  try {
    output = await ldd(binary);
  } catch {
    return { name, ok: true, detail: `${installedDetail}; its libraries couldn't be checked just now` };
  }
  // A failed ldd (no user namespace, no /usr/bin/ldd) prints no library lines
  // at all, and that must not read as "all its libraries".
  const listsLibraries = output.includes(" => ");
  if (!listsLibraries) return { name, ok: true, detail: `${installedDetail}; its libraries couldn't be checked just now` };
  const missing = [...output.matchAll(/^\s*(\S+) => not found/gm)].map((match) => match[1]!);
  if (missing.length === 0) return { name, ok: true, detail: `${installedDetail}, with all its libraries` };
  const packageNames = usesT64Names(osRelease()) ? { ...BROWSER_PACKAGES, ...T64_PACKAGES } : BROWSER_PACKAGES;
  const packages = new Set<string>();
  for (const library of missing) {
    const aptName = packageNames[library.split(".so")[0]!];
    if (aptName) packages.add(aptName);
  }
  const detail = `${installedDetail}, but these libraries are missing: ${missing.join(", ")}`;
  if (packages.size === 0) return { name, ok: false, detail, fix: "install the packages that provide them." };
  return { name, ok: false, detail, fix: `run \`sudo apt install ${[...packages].sort().join(" ")}\`.` };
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

// No service is fine: desk then runs while someone starts it. One that's
// installed must be up, and on Linux must outlive the owner's logout.
export function checkService(host = thisHost()): Check {
  const name = "service";
  const status = serviceStatus(host);
  if (!status?.installed) return { name, ok: true, detail: "not installed, so desk runs only while you start it" };
  if (!status.running) {
    return { name, ok: false, detail: `installed on port ${status.port}, but not running`, fix: `run \`desk service install --port ${status.port}\` again.` };
  }
  if (status.linger === false) {
    return { name, ok: false, detail: "running, but it stops when you log out", fix: `run \`sudo loginctl enable-linger ${host.user}\`.` };
  }
  return { name, ok: true, detail: `running on port ${status.port}` };
}

// DESK_HOME holds the session table and the setup code, so only the owner may read it.
export function checkDataFolder(home: string): Check {
  const name = "data folder";
  if (!existsSync(home)) return { name, ok: true, detail: `${home} will be made at the first start, readable only by you` };
  const stat = statSync(home);
  if (!stat.isDirectory()) {
    return { name, ok: false, detail: `${home} is not a folder`, fix: "move that file away, or set DESK_HOME to a folder." };
  }
  if (stat.uid !== process.getuid?.()) {
    return { name, ok: false, detail: `${home} belongs to another user`, fix: "give it back to your user, or set DESK_HOME to a folder of your own." };
  }
  const isPrivate = (stat.mode & 0o077) === 0;
  if (!isPrivate) return { name, ok: false, detail: `${home} can be read by other users`, fix: `run \`chmod 700 ${home}\`.` };
  return { name, ok: true, detail: `${home} is readable only by you` };
}

// serve.ts makes the default workspace at start-up, so a missing one is fine
// as long as the nearest path above it that exists is a folder it can write.
export function checkWorkspace(workspace = config.defaults.workspace): Check {
  const name = "workspace";
  let existing = workspace;
  while (!existsSync(existing)) existing = dirname(existing);
  const isMissing = existing !== workspace;
  if (!statSync(existing).isDirectory()) {
    const detail = isMissing ? `${workspace} can't be made, because ${existing} is a file` : `${workspace} is not a folder`;
    return { name, ok: false, detail, fix: "move that file away, or start desk with --workspace and a folder." };
  }
  const problem = workspaceProblem(workspace);
  if (problem) return { name, ok: false, detail: problem, fix: "start desk with --workspace and another folder." };
  if (!isMissing) return { name, ok: true, detail: `${workspace} is a folder desk can work in` };
  if (!isWritable(existing)) {
    const detail = `${workspace} can't be made, because ${existing} is not writable`;
    return { name, ok: false, detail, fix: "start desk with --workspace and another folder." };
  }
  return { name, ok: true, detail: `${workspace} will be made at the first start` };
}

function isWritable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// The environment this process was started with, as " NAME=value" pairs. It
// is what another process can read; process.env also holds what bun loaded
// from .env files, which stays in this process's memory.
function startingEnvironment(): string {
  if (process.platform === "linux") return " " + readFileSync("/proc/self/environ", "utf8").split("\0").join(" ");
  return execFileSync("/bin/ps", ["-wwE", "-o", "command=", "-p", String(process.pid)], { encoding: "utf8", env: smallEnv() });
}

// On macOS a sandboxed command can read the environment of the process that
// started it (KERN_PROCARGS2), and no Seatbelt rule blocks that, so desk can't
// keep an exported secret from its commands. Only names are shown, never values.
export function checkExportedSecrets(env: Record<string, string | undefined> = process.env, startedWith = startingEnvironment()): Check {
  const name = "exported secrets";
  const looksSecret = /(SECRET|TOKEN|PASSWORD|CREDENTIAL|_KEY)$/i;
  // Public and publishable keys are meant to be seen, so they end in _KEY without being secrets.
  const looksPublic = /(PUBLIC|PUBLISHABLE)_KEY$/i;
  const isSecretName = (key: string) => looksSecret.test(key) && !looksPublic.test(key);
  const isExported = (key: string) => startedWith.includes(` ${key}=`);
  const names = Object.keys(env).filter((key) => isSecretName(key) && env[key] !== "" && isExported(key));
  if (names.length === 0) return { name, ok: true, detail: "no exported variable is named like a secret" };
  const fix =
    "unset these in the shell that starts desk; every program started from that shell exposes them to sandboxed commands; use the connect screen for the model key.";
  return { name, ok: false, detail: names.sort().join(", "), fix };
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
// What a model server or a model name says reaches the terminal, and `desk remote`
// reads this output as JSON, so every line is cleaned the way a remote's output is.
export async function doctor(settings: { connection: Connection | null; home: string; port: number }): Promise<Check[]> {
  const checks = await runChecks(settings);
  return checks.map((check) => ({
    ...check,
    name: cleanOutput(check.name),
    detail: cleanOutput(check.detail),
    ...(check.fix === undefined ? {} : { fix: cleanOutput(check.fix) }),
  }));
}

async function runChecks(settings: { connection: Connection | null; home: string; port: number }): Promise<Check[]> {
  return [
    await checkSandbox(),
    settings.connection ? await checkCredentials(settings.connection) : await checkModel(null),
    ...(settings.connection ? await checkEndpoints(settings.connection) : []),
    ...(settings.connection ? [await checkChatGpt(settings.connection, settings.home)] : []),
    await checkPort(settings.port, settings.home),
    checkService(),
    checkDataFolder(settings.home),
    checkWorkspace(),
    checkBun(),
    checkRipgrep(),
    checkGit(),
    await checkBrowser(),
    checkDiskSpace(settings.home),
    checkExportedSecrets(),
  ];
}
