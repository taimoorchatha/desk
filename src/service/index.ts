// `desk service`: keeps desk running as the owner's user service, so it
// survives logging out and rebooting. A remote box runs desk this way, on its
// own 127.0.0.1, and a laptop reaches it through an SSH tunnel (cloud.md,
// Increment 2). systemd on Linux; launchd on macOS.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../../package.json";
import { isCompiled } from "../cli/doctor.ts";
import { linkSocketPath } from "../http/link.ts";
import { smallEnv } from "../sandbox/small-env.ts";
import * as launchd from "./launchd.ts";
import * as systemd from "./systemd.ts";
import { tunnelTextWhenUp } from "./tunnel.ts";

export type Run = (argv: string[]) => { code: number; stdout: string; stderr: string };

// Everything the service reads from this machine, passed in so tests record
// systemctl and friends instead of running them.
export type Host = {
  platform: string;
  env: Record<string, string | undefined>;
  execPath: string;
  compiled: boolean;
  user: string;
  uid: number;
  run: Run;
  print: (line: string) => void;
};

export type InstallOptions = { port: number; workspace?: string };
// What a unit holds: the install options and the data folder it runs on.
export type UnitOptions = InstallOptions & { home: string };
// linger is null where it doesn't apply (macOS).
export type PlatformStatus = { installed: boolean; running: boolean; port: number | null; linger: boolean | null };
export type ServiceStatus = PlatformStatus & { version: string };

type Platform = {
  install: (host: Host, options: UnitOptions, wasInstalled: boolean) => number;
  uninstall: (host: Host) => number;
  restart: (host: Host) => number;
  status: (host: Host) => PlatformStatus;
  // The data folder an installed service runs on, read back from its unit.
  servedHome: (host: Host) => string | null;
};

// The service's whole environment. Nothing comes from the installing shell,
// so a key exported there never lands in a service file.
// /opt/homebrew/bin is where Homebrew puts rg on Apple Silicon. Without it a
// service's search falls back to a scan in desk's own process instead of rg
// in the sandbox. It comes last, so no name found before resolves differently.
export const SERVICE_ENV = { DESK_NO_OPEN: "1", DESK_SERVICE: "1", PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin" };

// systemd expands % and $ in a unit, and launchd reads a plist as XML, so a
// path with anything else is refused rather than escaped.
export const SAFE_PATH = /^[A-Za-z0-9._/+-]+$/;

// Spawned by absolute path with an argv array, never through a shell.
// systemctl and loginctl find the owner's session bus through these two.
const SESSION_BUS = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

export function runCommand(argv: string[]) {
  try {
    const result = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: smallEnv(SESSION_BUS) });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  } catch (err) {
    return { code: 127, stdout: "", stderr: (err as Error).message };
  }
}

export function thisHost(): Host {
  return {
    platform: process.platform,
    env: process.env,
    execPath: process.execPath,
    compiled: isCompiled(import.meta.dir),
    user: userInfo().username,
    uid: userInfo().uid,
    run: runCommand,
    print: (line) => console.log(line),
  };
}

function platformFor(name: string): Platform | null {
  if (name === "linux") return systemd;
  if (name === "darwin") return launchd;
  return null;
}

export function serviceStatus(host: Host): ServiceStatus | null {
  const platform = platformFor(host.platform);
  if (!platform) return null;
  return { ...platform.status(host), version: packageJson.version };
}

// After `desk update` or its rollback has swapped the binary the service runs.
export function restartService(host: Host): "none" | "restarted" | "failed" {
  const platform = platformFor(host.platform);
  if (!platform || !platform.status(host).installed) return "none";
  return platform.restart(host) === 0 ? "restarted" : "failed";
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

// The data folder the service runs on, found as config.ts finds desk's own:
// the installing shell's DESK_HOME, else ~/.desk. The unit then pins it.
function serviceHome(host: Host): string {
  return resolve(host.env.DESK_HOME || join(host.env.HOME!, ".desk"));
}

// desk's mark on a data folder is its database: a desk.db whose migrations
// table lists desk's first migration. Opened read-only, so a foreign file is
// left as it was.
function holdsDeskDb(home: string): boolean {
  const path = join(home, "desk.db");
  if (!existsSync(path)) return false;
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    return db.query("SELECT id FROM migrations WHERE id = 'core-001-events'").get() !== null;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

// A folder desk may take: none yet (desk makes it), an empty one, or desk's
// own. Anything else may be another program's, whose files desk would open
// and write over (issue #97). A folder desk can't list or reach, it can't
// check, so that one is refused too, naming the error.
function folderVerdict(home: string): "usable" | "foreign" | { unreadable: string } {
  let entries: string[];
  try {
    if (!statSync(home).isDirectory()) return "foreign";
    entries = readdirSync(home);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
    if (code === "ENOENT") return "usable";
    return { unreadable: code };
  }
  if (entries.length === 0) return "usable";
  return holdsDeskDb(home) ? "usable" : "foreign";
}

async function install(host: Host, platform: Platform, options: InstallOptions): Promise<number> {
  const home = serviceHome(host);
  const paths = [host.execPath, home];
  if (options.workspace !== undefined) paths.push(options.workspace);
  const unsafe = paths.find((path) => !SAFE_PATH.test(path));
  if (unsafe !== undefined) {
    host.print(`desk: can't put ${JSON.stringify(unsafe)} in a service file; use a path of letters, digits and . _ / + - only`);
    return 1;
  }
  // Only one desk may run on a data folder, so a service started beside a desk
  // run by hand would exit at once and restart forever. A GET there mints no link.
  // The desk answering may be the service itself, but only if it runs on this folder.
  const current = platform.status(host);
  const deskOnHome = await fetch("http://desk/", { unix: linkSocketPath(home), signal: AbortSignal.timeout(2000) }).catch(() => null);
  const isServiceOnHome = current.running && platform.servedHome(host) === home;
  if (deskOnHome && !isServiceOnHome) {
    host.print(`desk: a desk you started by hand holds ${home}; stop it first, then install again`);
    return 5;
  }
  const verdict = folderVerdict(home);
  if (verdict === "foreign") {
    host.print(`desk: ${home} holds files desk didn't make (no desk.db of desk's), so the service won't use it. Pick another data folder: DESK_HOME=/path/to/folder desk service install`);
    return 6;
  }
  if (verdict !== "usable") {
    host.print(`desk: can't read ${home} (${verdict.unreadable}), so the service won't use it. Pick another data folder: DESK_HOME=/path/to/folder desk service install`);
    return 6;
  }
  // Installing again over a running service finds its port taken by that service.
  const isOwnPort = current.running && current.port === options.port;
  if (!isOwnPort && !(await isPortFree(options.port))) {
    host.print(`desk: port ${options.port} is in use on 127.0.0.1; pick another with --port`);
    return 3;
  }
  return platform.install(host, { ...options, home }, current.installed);
}

export async function runService(action: "install" | "uninstall" | "status", options: InstallOptions & { json: boolean }, host = thisHost()): Promise<number> {
  // A checkout's desk is bun running src/main.ts, with a PATH and a ~/.env a service wouldn't have.
  if (action === "install" && !host.compiled) {
    host.print("desk: install the desk binary first; a service can't run desk from a checkout");
    return 1;
  }
  const platform = platformFor(host.platform);
  if (!platform) {
    host.print(`desk: desk service runs on Linux and macOS, not ${host.platform}`);
    return 1;
  }
  if (action === "install") {
    const code = await install(host, platform, options);
    // Run over SSH, so the owner is likely at a laptop that needs the way in.
    const overSsh = code === 0 && host.env.SSH_CONNECTION !== undefined;
    if (overSsh) host.print(await tunnelTextWhenUp(linkSocketPath(serviceHome(host)), options.port));
    return code;
  }
  if (action === "uninstall") return platform.uninstall(host);

  const status = serviceStatus(host)!;
  if (options.json) {
    host.print(JSON.stringify(status));
    return 0;
  }
  if (!status.installed) {
    host.print("desk service: not installed");
    return 0;
  }
  const running = status.running ? "running" : "not running";
  const linger = status.linger === false ? ", but linger is off" : "";
  host.print(`desk service: on port ${status.port}, ${running}${linger}`);
  return 0;
}
