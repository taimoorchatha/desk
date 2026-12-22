// The macOS half of `desk service`: a launchd agent, kept alive by launchd.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Host, type PlatformStatus, SERVICE_ENV, type UnitOptions } from "./index.ts";

const LAUNCHCTL = "/bin/launchctl";
const LABEL = "dev.desk";

export function plistPath(env: Record<string, string | undefined>): string {
  return join(env.HOME!, "Library", "LaunchAgents", `${LABEL}.plist`);
}

// The agent's domain. gui/<uid> is the logged-in user's session; whether it
// exists over SSH with nobody at the screen, or user/<uid> is needed there,
// is unchecked (cloud.md's Checked list).
function domain(host: Host): string {
  return `gui/${host.uid}`;
}

// Every value here is a fixed word, a number or a path install has checked
// for XML-safe characters, so nothing needs escaping.
export function plistText(execPath: string, options: UnitOptions): string {
  const workspace = options.workspace === undefined ? [] : ["--workspace", options.workspace];
  const args = [execPath, "--port", String(options.port), ...workspace].map((arg) => `    <string>${arg}</string>`);
  const environment = Object.entries({ ...SERVICE_ENV, DESK_HOME: options.home }).map(([name, value]) => `    <key>${name}</key><string>${value}</string>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args,
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...environment,
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function status(host: Host): PlatformStatus {
  const path = plistPath(host.env);
  const installed = existsSync(path);
  const port = installed ? readFileSync(path, "utf8").match(/<string>--port<\/string>\s*<string>(\d+)<\/string>/)?.[1] : undefined;
  const printed = installed ? host.run([LAUNCHCTL, "print", `${domain(host)}/${LABEL}`]) : null;
  const running = printed !== null && printed.code === 0 && printed.stdout.includes("state = running");
  return { installed, running, port: port === undefined ? null : Number(port), linger: null };
}

// A plist written before the data folder was pinned ran desk on ~/.desk.
export function servedHome(host: Host): string | null {
  const path = plistPath(host.env);
  if (!existsSync(path)) return null;
  const pinned = readFileSync(path, "utf8").match(/<key>DESK_HOME<\/key><string>([^<]+)<\/string>/)?.[1];
  return pinned ?? resolve(host.env.HOME!, ".desk");
}

export function install(host: Host, options: UnitOptions, wasInstalled: boolean): number {
  // launchd keeps a loaded agent's old definition, and refuses to bootstrap it twice.
  if (wasInstalled) host.run([LAUNCHCTL, "bootout", `${domain(host)}/${LABEL}`]);
  const path = plistPath(host.env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, plistText(host.execPath, options));
  const result = host.run([LAUNCHCTL, "bootstrap", domain(host), path]);
  if (result.code !== 0) {
    host.print(`desk: launchctl bootstrap ${domain(host)} failed: ${result.stderr.trim()}`);
    return 1;
  }
  host.print(`desk: the service runs desk on 127.0.0.1:${options.port} with its data in ${options.home}, and launchd keeps it running`);
  return 0;
}

// For `desk update`: -k stops the running desk first, and launchd starts the
// new binary from the same plist, so the port, workspace and data folder stay.
export function restart(host: Host): number {
  const result = host.run([LAUNCHCTL, "kickstart", "-k", `${domain(host)}/${LABEL}`]);
  if (result.code !== 0) host.print(`desk: launchctl kickstart failed: ${result.stderr.trim()}`);
  return result.code;
}

export function uninstall(host: Host): number {
  const path = plistPath(host.env);
  if (!existsSync(path)) {
    host.print("desk: no service is installed");
    return 0;
  }
  host.run([LAUNCHCTL, "bootout", `${domain(host)}/${LABEL}`]);
  rmSync(path);
  host.print("desk: the service is stopped and removed");
  return 0;
}
