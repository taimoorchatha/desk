// What differs between ACP agents (docs/spec/acp.md, decision 1): one small
// data object per vendor, plus the code every profile shares to find its
// program and to build the sandbox policy its process runs under.
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { userHome } from "../config.ts";
import { defaultPolicy, isHidden, trustedSkillFoldersIn, workspaceProblem } from "../sandbox/index.ts";
import { realish } from "../tools/paths.ts";
import { allowedEnv } from "../tools/run-command.ts";
import type { SandboxPolicy } from "../types.ts";

// The program to run, as a real path, and the folders it is installed in,
// which its process may read. alsoRuns: the real path of the profile's
// second program, when it has one.
export type Found = { program: string; folders: string[]; alsoRuns?: string };

export type AgentProfile = {
  id: string; // the chat's provider: "kiro", "codex", "claude-code"
  name: string; // what the owner sees
  program: string[]; // names to look for on PATH, in order
  pathEnv?: string; // an environment variable that names the program, as the owner's override
  // Where the program found on PATH is a stand-in for the real one (Kiro's
  // shim), the real one's path. desk's sandbox can only confine the real one.
  unshim?(program: string): string;
  // A second program the agent runs, which must be found too: Claude Agent's
  // adapter runs the owner's own claude. Its folder joins the readable ones.
  alsoRuns?: { name: string; find(env: NodeJS.ProcessEnv): string | undefined };
  argv(found: Found): string[]; // the whole command line, program first
  env(found: Found): Record<string, string>; // added to allowedEnv() and TMPDIR
  readable: string[]; // home-relative, read-only
  writable: string[]; // home-relative, read-write; created when missing, when the agent starts
  // home-relative folders inside a writable one that stay read-only: code or
  // memory the owner's own shell or agent loads outside any sandbox
  readOnly?: string[];
  askingMode?: { configId?: string; modeId: string }; // the agent's mode that asks
  // What session/new adds to start on one of the agent's named agents, as
  // fields, never argv; absent when desk can't pick the agent's named agents.
  namedAgentParams?(named: string): Record<string, unknown>;
  commandOf(rawInput: unknown): string | undefined; // the command line of an execute call
  beforeLoad?(sessionId: string): void;
  version(found: Found): string[]; // argv that prints the version
  minVersion?: string;
  status(found: Found): string[]; // argv of the signed-in check; it prints no secret
  // How doctor names the program the two checks run, when its real file is
  // named otherwise: Claude Code's native install is versions/<number>.
  checkName?: string;
  signIn: string; // what to tell the owner when signed out
  personalOnly?: true;
};

export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// A relative PATH entry (the owner's real one has `~/.dotnet/tools`, a literal
// tilde) means desk's working directory, which a chat may be able to write to:
// it names no fixed folder, so it is skipped.
export function findOnPath(name: string, pathVar = process.env.PATH ?? ""): string | undefined {
  for (const folder of pathVar.split(delimiter).filter(isAbsolute)) {
    const candidate = join(folder, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function foundAt(program: string): Found {
  return { program, folders: [dirname(program)] };
}

// The agent and the second program it runs, or nothing when either is
// missing: an agent without its second program can't work.
export function findProgram(profile: AgentProfile, path?: string, env: NodeJS.ProcessEnv = process.env): Found | undefined {
  const found = findAgentProgram(profile, path, env);
  if (!found || !profile.alsoRuns) return found;
  const second = profile.alsoRuns.find(env);
  if (!second) return undefined;
  return { ...found, folders: [...found.folders, dirname(second)], alsoRuns: second };
}

// The name of the program desk can't find, so Settings can say which one
// to install; undefined when both are found.
export function missingProgram(profile: AgentProfile, path?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!findAgentProgram(profile, path, env)) return profile.program[0];
  const second = profile.alsoRuns;
  if (!second) return undefined;
  return second.find(env) ? undefined : second.name;
}

// `path` is the owner's setting. A path given that isn't a program finds
// nothing, rather than quietly falling back to another program on PATH.
function findAgentProgram(profile: AgentProfile, path: string | undefined, env: NodeJS.ProcessEnv): Found | undefined {
  const given = path ?? (profile.pathEnv ? env[profile.pathEnv] : undefined);
  if (given) return isAbsolute(given) && isExecutableFile(given) ? foundAt(realpathSync(given)) : undefined;
  for (const name of profile.program) {
    const onPath = findOnPath(name, env.PATH);
    if (!onPath) continue;
    const real = realpathSync(onPath);
    const unshimmed = profile.unshim?.(real) ?? real;
    return foundAt(isExecutableFile(unshimmed) ? unshimmed : real);
  }
  return undefined;
}

// defaultPolicy with the network on, plus the profile's folders. Nothing in
// src/sandbox/ changes: its refusals (home, the temp folder, hidden paths)
// still apply, and the hidden paths still win over every folder added here.
export function agentPolicy(profile: AgentProfile, found: Found, workspace: string, threadTmp: string): SandboxPolicy {
  const policy = defaultPolicy(workspace, threadTmp, true);
  const home = userHome();
  const inHome = (names: string[]) => names.map((name) => join(home, name));
  // A program that sits in home itself would otherwise open all of home.
  const installFolders = found.folders.filter((folder) => realish(folder) !== realish(home));
  const readable = [...inHome(profile.readable), ...installFolders].flatMap((path) => [path, realish(path)]);
  const writable = inHome(profile.writable).map((folder) => {
    // Inside the sandbox the agent can't create these: their parent (~/.kiro)
    // is read-only. desk's own process makes them, owner-only.
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return realish(folder);
  });
  for (const folder of writable) {
    const problem = workspaceProblem(folder);
    if (problem) throw new Error(problem);
  }
  // Made now, by desk, so the agent can't create one the owner's shell would
  // then source; protected, so it can't write inside an existing one.
  const readOnly = inHome(profile.readOnly ?? []).flatMap((folder) => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // A link sits in the writable folder, so the agent could swap it for a
    // folder of its own; only a real folder can be held read-only.
    if (lstatSync(folder).isSymbolicLink()) throw new Error(`${folder} is a link; desk needs it to be a real folder before ${profile.name} can run.`);
    return [folder, realish(folder)];
  });
  return {
    ...policy,
    readable: [...new Set([...policy.readable, ...readable])],
    writable: [...policy.writable, ...writable],
    // A trusted folder inside one of the profile's writable folders keeps its skills protected.
    protected: [...new Set([...policy.protected, ...readOnly, ...trustedSkillFoldersIn(writable)])],
  };
}

// Only desk's few allowed variables, so OPENAI_API_KEY, ANTHROPIC_API_KEY and
// desk's own settings never reach an agent: it uses its own sign-in.
export function agentEnv(profile: AgentProfile, found: Found, threadTmp: string): Record<string, string> {
  return { ...allowedEnv(), ...networkEnv(), ...caCopies(threadTmp), TMPDIR: threadTmp, ...profile.env(found) };
}

// Behind a corporate network an agent reaches its vendor only through the
// owner's proxy, trusting the company's certificate authority, so these pass
// to agent processes as the owner's terminal has them. Only to agents: desk's
// own commands and tools keep allowedEnv().
export const PROXY_URL_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
const CA_FILE_ENV = ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "AWS_CA_BUNDLE"];
// A folder of certificates passes, but is never opened to the agent: outside
// home (/etc/ssl/certs) the sandbox lets it be read already.
const PASSED_AS_IS = [...PROXY_URL_ENV, "NO_PROXY", "no_proxy", "SSL_CERT_DIR"];
export const NETWORK_ENV = [...PASSED_AS_IS, ...CA_FILE_ENV];

export function networkEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const withCredentials = proxiesWithCredentials(source);
  const env: Record<string, string> = {};
  for (const name of PASSED_AS_IS) {
    const value = source[name];
    if (value && !withCredentials.includes(name)) env[name] = value;
  }
  return env;
}

// Credentials stay out of process environments (m3.md): on macOS any
// sandboxed command, in any chat, can read a running agent's start-up
// environment through KERN_PROCARGS2. So a proxy URL with a user or password
// never passes, nor one desk can't parse, which might hold one.
export function proxiesWithCredentials(source: NodeJS.ProcessEnv = process.env): string[] {
  return PROXY_URL_ENV.filter((name) => {
    const value = source[name];
    if (!value) return false;
    const url = URL.parse(value.includes("://") ? value : `http://${value}`);
    return url === null || url.username !== "" || url.password !== "";
  });
}

// Base64 lines only between the markers, so nothing else in a file leaves it.
const CERTIFICATE = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;

// For each CA variable set, the certificates in the file it names, read by
// desk's own process; or its name in refused, when the path is relative,
// hidden at either end, not a regular file, or holds no certificate.
export function caCertificates(source: NodeJS.ProcessEnv = process.env): { certificates: Record<string, string>; refused: string[] } {
  const certificates: Record<string, string> = {};
  const refused: string[] = [];
  for (const name of CA_FILE_ENV) {
    const path = source[name];
    if (!path) continue;
    const pem = isAbsolute(path) ? certificatesIn(path) : undefined;
    if (pem) certificates[name] = pem;
    else refused.push(name);
  }
  return { certificates, refused };
}

function certificatesIn(path: string): string | undefined {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return undefined;
  }
  if (isHidden(path) || isHidden(real)) return undefined;
  let fd: number;
  try {
    // Non-blocking, so a pipe put there can't stall desk on the open.
    fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const blocks = readFileSync(fd, "utf8").match(CERTIFICATE);
    return blocks ? `${blocks.join("\n")}\n` : undefined;
  } finally {
    closeSync(fd);
  }
}

// The named CA file itself is never opened to the agent: it may sit where a
// chat's command can repoint it at another file in home. desk copies only its
// certificates into the chat's temp folder, and the variable names the copy.
function caCopies(threadTmp: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, pem] of Object.entries(caCertificates(source).certificates)) {
    // .crt, not .pem: the sandbox hides *.pem files as likely keys
    // (src/sandbox/secret-files.ts), and this one holds certificates only.
    const copy = join(threadTmp, `desk-ca-${name}.crt`);
    // The temp folder is writable to the chat's commands: whatever is there,
    // a link included, is removed, never written through.
    rmSync(copy, { force: true });
    writeFileSync(copy, pem, { flag: "wx", mode: 0o600 });
    env[name] = copy;
  }
  return env;
}

// The command line in an execute call's rawInput, which agents write as a
// string or as an argv array (a shell run as `sh -c "<command>"` gives the
// command inside). undefined when desk can't tell, so the call is asked about.
export function commandFromInput(rawInput: unknown): string | undefined {
  if (typeof rawInput !== "object" || rawInput === null) return undefined;
  const command = (rawInput as { command?: unknown }).command;
  if (typeof command === "string") return command || undefined;
  const isArgv = Array.isArray(command) && command.length > 0 && command.every((word) => typeof word === "string");
  if (!isArgv) return undefined;
  const [shell, flag, script] = command as string[];
  const isShellRun = command.length === 3 && systemShells.includes(shell!) && /^-\w*c$/.test(flag!);
  return isShellRun ? script : command.map(shellQuote).join(" ");
}

// Only these name a known program. `./bash` is whatever the agent put there,
// so unwrapping it would show and check "git status" while running that file.
const systemShells = ["sh", "bash", "zsh", ...["/bin", "/usr/bin"].flatMap((folder) => ["sh", "bash", "zsh"].map((name) => `${folder}/${name}`))];

function shellQuote(word: string): string {
  const isPlain = /^[\w@%+=:,./-]+$/.test(word);
  return isPlain ? word : `'${word.replaceAll("'", "'\\''")}'`;
}
