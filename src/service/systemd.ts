// The Linux half of `desk service`: a systemd user unit. With linger on, the
// owner's user manager starts at boot, so desk runs with nobody logged in.
// Some hosts reached over SSH have no user bus to talk to that manager, even
// with linger on; there desk prints a system unit for the owner to install.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Host, type PlatformStatus, SAFE_PATH, SERVICE_ENV, type UnitOptions } from "./index.ts";

const SYSTEMCTL = "/usr/bin/systemctl";
const LOGINCTL = "/usr/bin/loginctl";
const UNIT = "desk.service";

// One system manager serves every account, so each owner's system unit has
// its own name, as each user unit has its own folder; else alice's install
// would overwrite bob's.
export function systemUnitName(user: string): string {
  return `desk-${user}.service`;
}

export function unitPath(env: Record<string, string | undefined>): string {
  const configHome = env.XDG_CONFIG_HOME || join(env.HOME!, ".config");
  return join(configHome, "systemd", "user", UNIT);
}

export function unitText(execPath: string, options: UnitOptions): string {
  const workspace = options.workspace === undefined ? "" : ` --workspace ${options.workspace}`;
  const environment = Object.entries({ ...SERVICE_ENV, DESK_HOME: options.home }).map(([name, value]) => `Environment=${name}=${value}`);
  return [
    "[Unit]",
    "Description=desk, a self-hosted AI agent workspace",
    "",
    "[Service]",
    `ExecStart=${execPath} --port ${options.port}${workspace}`,
    "Restart=on-failure",
    ...environment,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

// The same desk as unitText, run by the system manager as the owner.
export function systemUnitText(execPath: string, options: UnitOptions, user: string): string {
  const workspace = options.workspace === undefined ? "" : ` --workspace ${options.workspace}`;
  const environment = Object.entries(SERVICE_ENV).map(([name, value]) => `Environment=${name}=${value}`);
  return [
    "[Unit]",
    "Description=desk, a self-hosted AI agent workspace",
    "After=network.target",
    "",
    "[Service]",
    `User=${user}`,
    `ExecStart=${execPath} --port ${options.port}${workspace}`,
    "Restart=always",
    `Environment=DESK_HOME=${options.home}`,
    ...environment,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

// Where desk's service can live on this host. "user": `systemctl --user`
// reaches the owner's manager. "system": it can't, but systemd runs the
// machine, so a system unit can. "none": systemd doesn't run this machine
// (not PID 1, as in most containers and WSL), or systemctl isn't where desk looks.
export type Manager = { kind: "user" } | { kind: "system"; busError: string } | { kind: "none"; why: string };

export function manager(host: Host): Manager {
  const user = host.run([SYSTEMCTL, "--user", "show-environment"]);
  if (user.code === 0) return { kind: "user" };
  // runCommand answers 127 when systemctl couldn't be started at all.
  if (user.code === 127) return { kind: "none", why: `there is no ${SYSTEMCTL}` };
  // The system manager answers this without root, and only where systemd is PID 1.
  const system = host.run([SYSTEMCTL, "show", "--property=Version"]);
  if (system.code !== 0) {
    const why = system.stderr.trim().split("\n")[0] || `systemctl show exited ${system.code}`;
    return { kind: "none", why };
  }
  return { kind: "system", busError: user.stderr.trim() || `systemctl --user exited ${user.code}` };
}

// Installing into /etc needs root, and desk never runs sudo, so the owner
// pastes one command. The unit rides inside it, so what they run is what they read.
function printSystemUnit(host: Host, options: UnitOptions, busError: string): number {
  const unsafe = [host.user, options.home].find((value) => !SAFE_PATH.test(value));
  if (unsafe !== undefined) {
    host.print(`desk: can't put ${JSON.stringify(unsafe)} in a service file; use a path of letters, digits and . _ / + - only`);
    return 1;
  }
  const name = systemUnitName(host.user);
  const command = [
    `sudo sh -c 'cat > /etc/systemd/system/${name} <<"EOF"`,
    systemUnitText(host.execPath, options, host.user).trimEnd(),
    "EOF",
    `systemctl daemon-reload && systemctl enable ${name} && systemctl restart ${name}'`,
  ].join("\n");
  // sudo -iu, su - and cron leave XDG_RUNTIME_DIR out, which hides a user manager that runs.
  const runtimeDir = `/run/user/${host.uid}`;
  const shellHidesManager = host.env.XDG_RUNTIME_DIR !== runtimeDir;
  const hint = shellHidesManager
    ? `desk: this shell's XDG_RUNTIME_DIR is ${host.env.XDG_RUNTIME_DIR ?? "unset"}, not ${runtimeDir}, as under sudo -iu or su -. ` +
      `If your user manager runs, \`export XDG_RUNTIME_DIR=${runtimeDir}\` and installing again gives a user service, with no root. Failing that:\n`
    : "";
  host.print(
    `${hint}desk: this machine has no systemd user bus (${busError}), so desk can't run as your user service.\n` +
      `A system unit that runs desk as ${host.user} works instead, and starts again after a reboot. ` +
      `Installing it needs root, so desk won't do it; run this once yourself:\n\n${command}`,
  );
  return 4;
}

function lingerOn(host: Host): boolean {
  const answer = host.run([LOGINCTL, "show-user", host.user, "--property=Linger"]);
  return answer.stdout.trim() === "Linger=yes";
}

// With no user bus, the service is the system unit printed by install, which
// the owner installed with sudo. Reading it needs no root.
function systemStatus(host: Host): PlatformStatus {
  const shown = host.run([SYSTEMCTL, "show", systemUnitName(host.user), "--property=LoadState,ActiveState,User,ExecStart"]).stdout;
  const lines = shown.split("\n");
  const installed = lines.includes("LoadState=loaded") && lines.includes(`User=${host.user}`);
  const running = installed && lines.includes("ActiveState=active");
  const port = installed ? shown.match(/^ExecStart=.* --port (\d+)/m)?.[1] : undefined;
  return { installed, running, port: port === undefined ? null : Number(port), linger: null };
}

// A user unit counts even when this shell can't reach the manager that runs it.
export function status(host: Host): PlatformStatus {
  const path = unitPath(host.env);
  const installed = existsSync(path);
  const where = manager(host);
  if (where.kind === "system" && !installed) return systemStatus(host);
  const port = installed ? readFileSync(path, "utf8").match(/^ExecStart=\S+ --port (\d+)/m)?.[1] : undefined;
  const canAsk = installed && where.kind === "user";
  const running = canAsk && host.run([SYSTEMCTL, "--user", "is-active", "--quiet", UNIT]).code === 0;
  return { installed, running, port: port === undefined ? null : Number(port), linger: lingerOn(host) };
}

// A unit written before the data folder was pinned ran desk on ~/.desk. With
// no user bus the service is the system unit, whose pinned folder systemctl
// shows on one line: Environment=DESK_HOME=/path DESK_NO_OPEN=1 ...
export function servedHome(host: Host): string | null {
  const path = unitPath(host.env);
  if (existsSync(path)) {
    const pinned = readFileSync(path, "utf8").match(/^Environment=DESK_HOME=(.+)$/m)?.[1];
    return pinned ?? resolve(host.env.HOME!, ".desk");
  }
  if (manager(host).kind !== "system") return null;
  const shown = host.run([SYSTEMCTL, "show", systemUnitName(host.user), "--property=Environment"]).stdout;
  return shown.match(/^Environment=(?:.* )?DESK_HOME=(\S+)/m)?.[1] ?? null;
}

export function install(host: Host, options: UnitOptions, wasInstalled: boolean): number {
  const where = manager(host);
  const hasUserUnit = existsSync(unitPath(host.env));
  if (where.kind === "system" && hasUserUnit) {
    host.print(unreachableText(host, where.busError, "reinstall"));
    return 1;
  }
  if (where.kind === "none") {
    host.print(`desk: desk service needs systemd, and it doesn't run this machine (${where.why}). Run \`desk\` to start desk by hand instead.`);
    return 1;
  }
  if (where.kind === "system") return printSystemUnit(host, options, where.busError);
  // Without linger the user manager, and desk with it, stops at logout. Turning
  // it on needs root, so the owner runs it; desk never asks for sudo.
  if (!lingerOn(host)) {
    host.print(`desk: the service would stop when you log out. Run this once, then install again:\n  sudo loginctl enable-linger ${host.user}`);
    return 4;
  }
  const path = unitPath(host.env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, unitText(host.execPath, options));
  const steps = [["daemon-reload"], ["enable", "--now", UNIT]];
  // enable --now leaves a running service on its old unit.
  if (wasInstalled) steps.push(["restart", UNIT]);
  for (const step of steps) {
    const result = host.run([SYSTEMCTL, "--user", ...step]);
    if (result.code !== 0) {
      host.print(`desk: systemctl --user ${step.join(" ")} failed: ${result.stderr.trim()}`);
      return 1;
    }
  }
  host.print(`desk: the service runs desk on 127.0.0.1:${options.port} with its data in ${options.home}, and starts again after a reboot`);
  return 0;
}

// For `desk update`: the unit is unchanged, so the port, workspace and data folder stay.
export function restart(host: Host): number {
  const where = manager(host);
  if (where.kind === "system" && existsSync(unitPath(host.env))) {
    host.print(unreachableText(host, where.busError, "restart"));
    return 1;
  }
  if (where.kind === "system") {
    host.print(`desk: the desk system service needs root to restart; to run this version, run:\n  sudo systemctl restart ${systemUnitName(host.user)}`);
    return 1;
  }
  const result = host.run([SYSTEMCTL, "--user", "restart", UNIT]);
  if (result.code !== 0) host.print(`desk: systemctl --user restart ${UNIT} failed: ${result.stderr.trim()}`);
  return result.code;
}

export function uninstall(host: Host): number {
  const where = manager(host);
  const path = unitPath(host.env);
  const hasUserUnit = existsSync(path);
  // Non-zero, so `desk uninstall` keeps the binary the unit still runs.
  if (where.kind === "system" && hasUserUnit) {
    host.print(unreachableText(host, where.busError, "remove"));
    return 1;
  }
  if (where.kind === "system") return printSystemUninstall(host);
  if (!hasUserUnit) {
    host.print("desk: no service is installed");
    return 0;
  }
  host.run([SYSTEMCTL, "--user", "disable", "--now", UNIT]);
  rmSync(path);
  host.run([SYSTEMCTL, "--user", "daemon-reload"]);
  host.print("desk: the service is stopped and removed");
  return 0;
}

function printSystemUninstall(host: Host): number {
  if (!systemStatus(host).installed) {
    host.print("desk: no service is installed");
    return 0;
  }
  const name = systemUnitName(host.user);
  const command = `sudo sh -c 'systemctl disable --now ${name} && rm /etc/systemd/system/${name} && systemctl daemon-reload'`;
  host.print(`desk: the desk system service needs root to remove; run this once yourself, then run the uninstall again:\n  ${command}`);
  return 4;
}

// The user unit is there, but this shell (sudo -iu, su -, cron) can't reach
// the manager that runs it, so desk changes nothing.
function unreachableText(host: Host, busError: string, action: string): string {
  return (
    `desk: your desk service is installed (${unitPath(host.env)}), but this shell can't reach your user manager to ${action} it (${busError}).\n` +
    `Run \`export XDG_RUNTIME_DIR=/run/user/${host.uid}\` and try again, or log in over SSH as ${host.user}.`
  );
}
