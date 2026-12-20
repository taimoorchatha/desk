// Rule 1 of docs/spec/m3.md: every process desk spawns for the model goes
// through src/sandbox/. This scans src/ for any other way to start a process.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const IMPORT_CONFIGS = ["tsconfig.json", "jsconfig.json", "package.json", "node_modules"];
const PATTERNS = [
  /\bspawn\(/,
  /Bun\.spawn/,
  /Bun\.spawnSync/,
  /Bun\.\$/,
  /child_process/,
  /\bexecSync?\(/,
  /\bexecFile(Sync)?\(/,
  // The ways around the call shapes above (audit 2, SBX-6): a value imported
  // or required from "bun" under any name ($, spawn as run), Bun indexed,
  // handed on whole or reached through globalThis (Bun["spawn"],
  // `const { spawn: go } = Bun`), the editor opener and a native module.
  /^(?!\s*import type\b).*\bfrom\s*["']bun["']/,
  /\b(import|require)\s*\(\s*["']bun["']/,
  /\bBun\s*(\?\.)?\[/,
  /=\s*Bun\s*(;|$)/,
  /[(,]\s*Bun\s*[,)]/,
  /\bglobalThis\s*(\?\.|\.)\s*Bun\b/,
  /\bglobalThis\s*(\?\.)?\s*\[\s*["'`]Bun\b/,
  /\bopenInEditor\b/,
  /\bprocess\s*\.\s*(binding|_linkedBinding|dlopen)\b/,
];
// An import or require of anything but one plain string, which could spell
// child_process in pieces. Prose says "import (", so this one alone skips
// lines that are all comment; the patterns above check every line, because a
// template literal's line can start with // and still run code in ${}.
const BUILT_UP_IMPORT = /\b(import|require)\s*\((?!\s*(["'])[^"'`]*\2\s*[,)])/;

function startsProcess(line: string): boolean {
  if (PATTERNS.some((pattern) => pattern.test(line))) return true;
  const isComment = line.trim().startsWith("//");
  return !isComment && BUILT_UP_IMPORT.test(line);
}

// Quoted, so a comment that names bun:ffi in prose isn't a loader.
function loadsNativeCode(line: string): boolean {
  return /["'`]bun:ffi["'`]|\bdlopen\(/.test(line);
}
// Native code can call posix_spawn itself, so bun:ffi is for these files only:
// each reads or signals processes through libSystem, and each is a guard rail.
const FFI_FILES = ["src/sandbox/processes.ts", "src/http/client-process.ts", "src/browser/host-pids.ts", "src/pool/procs.ts", "src/pool/probe/macos.ts"];
// dev.ts starts desk itself; the checkpoint runner has its own policy.
// Remote machines (cloud.md, Increment 2, approved by the owner): ssh.ts runs
// ssh and ssh-keygen with a fixed argv the model never writes.
const ALLOWED_FILES = ["src/dev.ts", "src/checkpoints/git.ts", "src/machines/ssh.ts"];
// `desk service` runs systemctl, loginctl and launchctl for the owner, never for the model.
const ALLOWED_FOLDERS = ["src/sandbox/", "src/service/"];
// Sign-in (signin.md, owner-approved in v0.1-plan.md) runs fixed programs
// outside the sandbox, by absolute path, with an argv no model or request
// writes. The whole line must be one of these, so no other spawn rides on it.
const SIGN_IN_SPAWNS: Record<string, string[]> = {
  // The peer check asks lsof which program holds the client's end of a connection.
  "src/http/client-process.ts": ['const lsof = Bun.spawn([lsofPath, "-nP", `-iTCP@127.0.0.1:${clientPort}`, "-sTCP:ESTABLISHED", "-Fpun"], { stdout: "pipe", stderr: "ignore", env: smallEnv() });'],
  // The approval window: osascript with a fixed script on stdin, or zenity or
  // kdialog from /usr/bin or /bin; and launchctl, to ask once whether desk runs
  // in the owner's screen session.
  "src/http/signin-dialog.ts": [
    'program = Bun.spawn(argv, { stdin: new Blob([script]), stdout: "pipe", stderr: "pipe", env });',
    'const manager = Bun.spawnSync([launchctl, "managername"], { stdin: "ignore", stderr: "ignore", env: smallEnv() });',
  ],
};
// The one browser opener (hosted.md VA1, owner-approved in v0.1-plan.md):
// `desk`, `bun run dev`, `desk open` and `desk remote open` hand a sign-in link to osascript on
// stdin, never in its arguments, where `ps` would show the code.
const BROWSER_OPENER = 'const opener = Bun.spawn([osascript, "-"], { stdin: new Blob([script]), stdout: "ignore", stderr: "ignore", env: smallEnv(), timeout: OPEN_MS });';

// The terminal pane (terminal.md, owner-approved 2026-12-18) runs the owner's
// own shell outside the sandbox, with the allow-listed environment of
// src/terminal/env.ts. Only this whole line may start it.
const TERMINAL_SPAWN = "const proc = Bun.spawn(argv, { cwd, env, terminal });";

const DOCTOR_PS = 'return execFileSync("/bin/ps", ["-wwE", "-o", "command=", "-p", String(process.pid)], { encoding: "utf8", env: smallEnv() });';

function spawnSites(): string[] {
  const files = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" });
  const sites: string[] = [];
  for (const file of files.filter((name) => /\.tsx?$/.test(name))) {
    const path = join("src", file);
    const lines = readFileSync(join(root, path), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (startsProcess(line)) sites.push(`${path}:${i + 1}: ${line.trim()}`);
    });
  }
  return sites;
}

function isAllowed(site: string): boolean {
  const path = site.split(":")[0]!;
  // The whole line must be the opener's call, so no second spawn rides on it.
  const code = site.slice(site.indexOf(": ") + 2);
  const isBrowserOpener = path === "src/cli/open.ts" && code === BROWSER_OPENER;
  // doctor runs ps on desk's own pid to read its starting environment; a
  // sandboxed ps can't, because Seatbelt refuses to exec a setuid program.
  const isDoctorImport = path === "src/cli/doctor.ts" && code === 'import { execFileSync } from "node:child_process";';
  const isDoctorPs = path === "src/cli/doctor.ts" && code === DOCTOR_PS;
  const isSignIn = SIGN_IN_SPAWNS[path]?.includes(code) === true;
  const isTerminal = path === "src/terminal/pty.ts" && code === TERMINAL_SPAWN;
  const isInAllowedFolder = ALLOWED_FOLDERS.some((folder) => path.startsWith(folder));
  return isInAllowedFolder || ALLOWED_FILES.includes(path) || isBrowserOpener || isDoctorImport || isDoctorPs || isSignIn || isTerminal;
}

test("only src/sandbox/ spawns processes for the model", () => {
  const sites = spawnSites();
  expect(sites.some((site) => site.startsWith("src/sandbox/index.ts"))).toBe(true);
  expect(sites.filter((site) => !isAllowed(site))).toEqual([]);
});

// Each line here started a program, or could, and passed the call-shape
// patterns before audit 2 (SBX-6).
test("the audit sees a process started under another name", () => {
  const evasions = [
    'import { $ } from "bun";',
    'import { spawnSync as run } from "bun";',
    "} from \"bun\";",
    'const { spawn: go } = Bun; go(["sh"]);',
    "const runtime = Bun",
    "use(Bun);",
    'const proc = Bun["spawn"](["sh"]);',
    'const cp = await import("node:" + "child" + "_process");',
    "const cp = require(`node:${name}`);",
    "const cp = await import(name);",
    'Bun.openInEditor("/tmp/x");',
    'process.dlopen(module, "/tmp/evil.node");',
    'process.binding("spawn_sync");',
    'const { spawnSync: run } = require("bun");',
    'const { $: sh } = await import("bun");',
    "const B = globalThis.Bun;",
    'globalThis["Bun"].spawn(["sh"]);',
    // A template literal's line can start with // and still run code.
    '// ${Bun.spawnSync(["open", "-a", "Calculator"]).exitCode}',
  ];
  for (const line of evasions) expect({ line, found: startsProcess(line) }).toEqual({ line, found: true });
  const harmless = ['import type { Server } from "bun";', 'const page = await import("./page.tsx");', 'type T = typeof import("./a.ts").b;', '"desk runs Bun with " +', "// died at its import (GR-B8)."];
  for (const line of harmless) expect({ line, found: startsProcess(line) }).toEqual({ line, found: false });
});

// The native-code check reads every line too, comments included.
test("a dlopen hidden in a template literal's // line is still seen as native code", () => {
  expect(loadsNativeCode('// ${require("bun:ffi").dlopen("/tmp/x.dylib", {})}')).toBe(true);
  expect(loadsNativeCode("// Calls libSystem through bun:ffi (GR-B9).")).toBe(false);
});

test("only the listed files load native code", () => {
  const files = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name));
  const loaders = files.map((file) => join("src", file)).filter((path) => {
    return readFileSync(join(root, path), "utf8").split("\n").some(loadsNativeCode);
  });
  expect(loaders.sort()).toEqual([...FFI_FILES].sort());
});

// The audit reads src/ alone, so nothing may point an import in src/ at a
// file elsewhere (audit 2, SBX-2 and SBX-6). Bun reads the nearest tsconfig.json
// or jsconfig.json, the nearest package.json (a package imports itself by name)
// and every node_modules above an importing file, so none may sit in src/.
test("tsconfig.json can't send an import somewhere else", () => {
  const options = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"));
  expect(options.extends).toBeUndefined();
  expect(options.compilerOptions.paths).toBeUndefined();
  expect(options.compilerOptions.baseUrl).toBeUndefined();
  expect(existsSync(join(root, "jsconfig.json"))).toBe(false);
  const entries = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" });
  const isImportConfig = (entry: string) => entry.split("/").some((name) => IMPORT_CONFIGS.includes(name.toLowerCase()));
  expect(entries.filter(isImportConfig)).toEqual([]);
});

// Quality checks (quality.md, DB 3, owner-approved in v0.1-plan.md) run code
// the model may have written. src/quality/ starts no process itself, and its
// spawner, though it sits in an allowed folder, may start one only through
// sandboxedSpawn, so no check ever runs outside the sandbox.
test("quality checks start processes only through sandboxedSpawn", () => {
  const isCheckCode = (site: string) => site.startsWith("src/quality/") || site.startsWith("src/sandbox/check-policy.ts");
  expect(spawnSites().filter(isCheckCode)).toEqual([]);
  const spawner = readFileSync(join(root, "src/sandbox/check-policy.ts"), "utf8");
  expect(spawner).toContain("const child = sandboxedSpawn(argv, policy, {");
  expect(isAllowed("src/quality/run.ts:9: const child = spawn(argv);")).toBe(false);
});

test("the remote machines increment may spawn only from its own files, and opens links through the one opener", () => {
  expect(isAllowed("src/service/systemd.ts:5: Bun.spawnSync(argv)")).toBe(true);
  expect(isAllowed("src/machines/ssh.ts:5: Bun.spawn(argv)")).toBe(true);
  expect(isAllowed("src/machines/known-hosts.ts:5: Bun.spawn(argv)")).toBe(false);
  expect(isAllowed("src/cli/remote.ts:9: Bun.spawn([opener, signInUrl]);")).toBe(false);
  expect(spawnSites().filter((site) => site.startsWith("src/cli/remote.ts"))).toEqual([]);
});

// A1-20: a runner's program parameter is how a fake gets in, so it is checked in one place.
test("ssh.ts starts only the program programFor gives it, which is a fixed path outside tests", () => {
  const source = readFileSync(join(root, "src/machines/ssh.ts"), "utf8");
  expect(source).toContain('const SSH = "/usr/bin/ssh";');
  expect(source).toContain('const SSH_KEYGEN = "/usr/bin/ssh-keygen";');
  expect(spawnSites().filter((site) => site.startsWith("src/machines/ssh.ts"))).toHaveLength(1);
  expect(source).toContain("Bun.spawn([program, ...args]");
  expect(source.match(/start\(programFor\(/g)).toHaveLength(2);
  expect(source.match(/\bstart\(/g)).toHaveLength(3); // the definition and the two calls
});

test("a sign-in link is opened from one line, with osascript by absolute path", () => {
  expect(isAllowed(`src/cli/open.ts:9: ${BROWSER_OPENER}`)).toBe(true);
  expect(isAllowed(`src/cli/open.ts:9: ${BROWSER_OPENER} Bun.spawn(["sh", "-c", line]);`)).toBe(false);
  expect(isAllowed('src/cli/open.ts:9: Bun.spawn(["open", url]);')).toBe(false);
  expect(isAllowed(`src/cli/remote.ts:9: ${BROWSER_OPENER}`)).toBe(false);
  // serve.ts's start-up `open` had the code in its arguments (A1-4); it now calls openInBrowser.
  expect(isAllowed('src/serve.ts:9: Bun.spawn(["open", setupUrl]);')).toBe(false);
  expect(spawnSites().filter((site) => site.startsWith("src/serve.ts"))).toEqual([]);
  expect(spawnSites().filter((site) => site.startsWith("src/dev.ts") && /open|setup/i.test(site))).toEqual([]);
  expect(spawnSites().filter((site) => site.startsWith("src/cli/open.ts"))).toHaveLength(1);
  expect(readFileSync(join(root, "src/cli/open.ts"), "utf8")).toContain('const OSASCRIPT = "/usr/bin/osascript";');
});

test("sign-in may run only its fixed programs, each by absolute path", () => {
  expect(isAllowed('src/http/client-process.ts:9: Bun.spawn(["sh", "-c", line]);')).toBe(false);
  expect(isAllowed(`src/http/guard.ts:9: ${SIGN_IN_SPAWNS["src/http/client-process.ts"]![0]}`)).toBe(false);
  const peerCheck = readFileSync(join(root, "src/http/client-process.ts"), "utf8");
  expect(peerCheck).toContain('const LSOF = "/usr/sbin/lsof";');
  expect(isAllowed('src/http/signin-dialog.ts:9: Bun.spawn(["sh", "-c", line]);')).toBe(false);
  const dialog = readFileSync(join(root, "src/http/signin-dialog.ts"), "utf8");
  expect(dialog).toContain('const OSASCRIPT = "/usr/bin/osascript";');
  expect(dialog).toContain('const LAUNCHCTL = "/bin/launchctl";');
  expect(dialog).toContain('const PROGRAM_FOLDERS = ["/usr/bin", "/bin"];');
});

test("the terminal starts the owner's shell from one line, with the terminal's own environment", () => {
  expect(isAllowed(`src/terminal/pty.ts:9: ${TERMINAL_SPAWN}`)).toBe(true);
  expect(isAllowed(`src/terminal/pty.ts:9: ${TERMINAL_SPAWN} Bun.spawn(["sh", "-c", line]);`)).toBe(false);
  expect(isAllowed(`src/terminal/sessions.ts:9: ${TERMINAL_SPAWN}`)).toBe(false);
  expect(isAllowed(`src/http/terminals.ts:9: ${TERMINAL_SPAWN}`)).toBe(false);
  expect(spawnSites().filter((site) => site.startsWith("src/terminal/"))).toHaveLength(1);
  expect(readFileSync(join(root, "src/terminal/pty.ts"), "utf8")).toContain("const env = terminalEnv();");
});

// B-5: a program started outside the sandbox gets a small environment, never
// desk's own, which holds what bun loaded from ~/.env (the model key). desk's
// own start-up (dev.ts) and the two lines that run under the sandbox, whose
// env the caller builds, are the exceptions; every other spawn, getconf and
// xcode-select included, must name an env on its line, and none may pass
// process.env.
const SANDBOXED_SPAWNS = [
  "const child = spawn(command!, args, { cwd: opts.cwd, env: opts.env,",
  "const child = repo.spawn(argv, policy, { cwd: repo.workspace, env });",
];
test("every program desk starts outside the sandbox is given a small environment", () => {
  const isException = (site: string) => {
    const code = site.slice(site.indexOf(": ") + 2);
    return site.startsWith("src/dev.ts") || SANDBOXED_SPAWNS.some((line) => code.startsWith(line));
  };
  const unsandboxed = spawnSites().filter((site) => !isException(site) && !site.includes("child_process"));
  expect(unsandboxed.length).toBeGreaterThanOrEqual(8);
  for (const site of unsandboxed) {
    expect(site).toMatch(/\benv\b/);
    expect(site).not.toContain("process.env");
  }
  expect(unsandboxed.some((site) => site.includes("/usr/bin/getconf"))).toBe(true);
  expect(unsandboxed.some((site) => site.includes("/usr/bin/xcode-select"))).toBe(true);
  const dialog = readFileSync(join(root, "src/http/signin-dialog.ts"), "utf8");
  // runWindow has no default environment to fall back on.
  expect(dialog).toContain("read: (exit: Exit) => WindowAnswer, env: Env): SignInWindow");
});
