// The steps of setting desk up on another machine, as data (docs/spec/cloud.md,
// "Every step shows its command and waits for you"). setupPlan is pure: the
// setup calls it again whenever it learns a fact, so a desk found on the box
// drops the install steps. The model never writes a step.
import { randomBytes } from "node:crypto";
import { releaseTarget, type ReleaseFound, type ReleaseMissing } from "./release.ts";

export type SetupKind = "add" | "update" | "remove";
export type StepKind = "run" | "trust" | "you-run" | "open";
// defaultSkip: a step that loses the owner's data. Only the owner's own Run
// runs it; "run the remaining steps without asking" stops there.
export type Step = { id: string; title: string; why: string; kind: StepKind; commands: string[][]; defaultSkip?: true };

// What `<desk> service status --json` prints on the box.
export type BoxStatus = { installed: boolean; running: boolean; port: number | null; version: string; linger: boolean | null };

export type Facts = {
  dest: string; // [user@]host, already checked
  pin: { knownHosts: string; alias: string }; // desk's known_hosts, and the name the box's key is pinned under there
  port: number; // the box's port, free here and among this laptop's machines
  // The laptop ports a machine may use. Each is a browser origin with its own
  // cookie, so a box's say-so about its port counts only inside this range.
  portRange: { first: number; last: number };
  laptopPort: number;
  otherPorts: number[]; // the ports of this laptop's other machines, removed ones too: a port is never reused
  upload: string; // the upload's temporary name, from newUploadName
  os?: "Linux" | "Darwin";
  arch?: string;
  user?: string;
  found?: { desk: string; version: string; status: BoxStatus | null }; // a desk already on the box
  sandbox?: boolean;
  linger?: boolean;
  release?: ReleaseFound | ReleaseMissing;
  leftovers?: string[]; // what a remove found still there
  keyChanged?: boolean; // the box answers with a key other than the pinned one
};

export const INSTALLED_DESK = ".local/bin/desk";

export function newUploadName(): string {
  return `.desk-upload-${randomBytes(8).toString("hex")}`;
}

function onBox(facts: Facts, ...words: string[]): string[] {
  return ["ssh", facts.dest, ...words];
}

// For the steps the owner runs in their own terminal: plain `ssh` would trust
// the owner's known_hosts, not the key checked in the trust step, so it
// carries desk's pin. UpdateHostKeys=no, as in desk's own ssh, so a config
// that says yes can't add keys under desk's alias.
function ownSsh(facts: Facts, ...words: string[]): string[] {
  const { knownHosts, alias } = facts.pin;
  // The shell and then ssh's own parser each read the value: a path with a
  // space needs ssh's double quotes inside the shell's single ones, and ssh
  // would read % as a token. A " or \ can't be quoted for every OpenSSH.
  const isPlain = /^[A-Za-z0-9._/:=@+,-]+$/.test(knownHosts);
  if (/["\\\n]/.test(knownHosts)) return ["echo", "refused:", "desk-data-folder-has-a-quote-or-backslash"];
  const inSingleQuotes = `'UserKnownHostsFile="${knownHosts.replaceAll("%", "%%").replaceAll("'", "'\\''")}"'`;
  const fileOption = isPlain ? `UserKnownHostsFile=${knownHosts}` : inSingleQuotes;
  const pinned = ["StrictHostKeyChecking=yes", fileOption, "GlobalKnownHostsFile=/dev/null", "KnownHostsCommand=none", "UpdateHostKeys=no", `HostKeyAlias=${alias}`];
  return ["ssh", "-t", ...pinned.flatMap((option) => ["-o", option]), facts.dest, ...words];
}

function isClash(facts: Facts, port: number): boolean {
  return port === facts.laptopPort || facts.otherPorts.includes(port);
}

// A desk already running as a service, on a port in desk's range that nothing
// here needs, is used as it is. Any other port the box names is not taken:
// the service step then installs on a port this laptop chose.
export function keepsFoundDesk(facts: Facts): boolean {
  const status = facts.found?.status;
  if (!status) return false;
  // No port to tunnel to, so the service step installs on facts.port.
  if (status.port === null) return false;
  const isService = status.installed && status.running;
  const { first, last } = facts.portRange;
  const isInRange = status.port >= first && status.port <= last;
  return isService && isInRange && !isClash(facts, status.port);
}

export function boxPort(facts: Facts): number {
  if (keepsFoundDesk(facts)) return facts.found!.status!.port!;
  return facts.port;
}

function deskOnBox(facts: Facts): string {
  return facts.found?.desk ?? INSTALLED_DESK;
}

function sandboxStep(facts: Facts): Step {
  const title = "Check the sandbox";
  if (facts.sandbox === false) {
    const why = "desk runs commands inside bubblewrap, and installing it needs root. Run this yourself on Ubuntu or Debian; otherwise install bubblewrap with your package manager. Then press \"I ran it\".";
    return { id: "sandbox", title, why, kind: "you-run", commands: [ownSsh(facts, "sudo", "apt-get", "install", "-y", "bubblewrap")] };
  }
  return { id: "sandbox", title, why: "desk runs commands inside bubblewrap.", kind: "run", commands: [onBox(facts, "bwrap", "--version")] };
}

function lingerStep(facts: Facts): Step {
  const title = "Keep desk running after you log out";
  const user = facts.user;
  if (facts.linger === false && user) {
    const why = "Without linger, a user service stops when your last SSH session closes. Turning it on needs root, so run this yourself, then press \"I ran it\".";
    return { id: "linger", title, why, kind: "you-run", commands: [ownSsh(facts, "sudo", "loginctl", "enable-linger", user)] };
  }
  const commands = user ? [onBox(facts, "loginctl", "show-user", user, "--property=Linger")] : [];
  return { id: "linger", title, why: "Without linger, a user service stops when your last SSH session closes.", kind: "run", commands };
}

function releaseStep(facts: Facts): Step {
  const title = "Find the desk binary";
  const release = facts.release;
  if (release && "kind" in release) return { id: "release", title, ...release };
  const target = facts.os && facts.arch ? releaseTarget(facts.os, facts.arch) : "the box";
  return { id: "release", title, why: `desk finds the desk binary for ${target} at this laptop's version, and hashes it here.`, kind: "run", commands: [] };
}

function installSteps(facts: Facts): Step[] {
  const upload = `.local/bin/${facts.upload}`;
  const hashWords = facts.os === "Darwin" ? ["shasum", "-a", "256", upload] : ["sha256sum", upload];
  return [
    releaseStep(facts),
    { id: "upload", title: "Upload it", why: "The binary goes to a temporary name, so nothing is replaced until its hash is checked.", kind: "run", commands: [onBox(facts, "mkdir", "-p", ".local/bin"), onBox(facts, "dd", `of=${upload}`, "bs=1048576")] },
    { id: "check", title: "Check its hash on the box", why: "Only a copy whose SHA-256 matches the one checked here is installed.", kind: "run", commands: [onBox(facts, ...hashWords), onBox(facts, "chmod", "755", upload), onBox(facts, "mv", "-f", upload, INSTALLED_DESK)] },
  ];
}

function serviceStep(facts: Facts): Step {
  const why = facts.found ? `The desk there isn't a service, or its port is one this laptop needs. Skip keeps it as it is.` : "The service keeps desk running on the box's own 127.0.0.1.";
  return { id: "service", title: `Run desk as a service on port ${facts.port}`, why, kind: "run", commands: [onBox(facts, deskOnBox(facts), "service", "install", "--port", String(facts.port))] };
}

function doctorStep(facts: Facts): Step {
  return { id: "doctor", title: "Check desk there", why: "Ready when every check but the model is ok; you connect a model in its own Settings.", kind: "run", commands: [onBox(facts, deskOnBox(facts), "doctor", "--json")] };
}

function addPlan(facts: Facts): Step[] {
  const desk = deskOnBox(facts);
  const port = String(boxPort(facts));
  const steps: Step[] = [
    { id: "config", title: "Check your SSH config", why: "desk refuses a destination whose config adds forwards or a KnownHostsCommand.", kind: "run", commands: [["ssh", "-G", facts.dest]] },
    { id: "host-key", title: "Trust the box's host key", why: "A probe that logs in with nothing reads the key the box offers. Check it on the box before you trust it.", kind: "trust", commands: [] },
    { id: "login", title: "Log in", why: "desk uses your own SSH agent and keys, and never asks for a password.", kind: "run", commands: [onBox(facts, "true")] },
    { id: "read", title: "Read the box", why: "Its system, your user there, and any desk already installed.", kind: "run", commands: [onBox(facts, "uname", "-sm"), onBox(facts, "id", "-un"), onBox(facts, INSTALLED_DESK, "--version"), onBox(facts, "desk", "--version"), onBox(facts, desk, "service", "status", "--json")] },
  ];
  if (facts.os !== "Darwin") steps.push(sandboxStep(facts), lingerStep(facts));
  if (!facts.found) steps.push(...installSteps(facts));
  if (!keepsFoundDesk(facts)) steps.push(serviceStep(facts));
  steps.push(
    doctorStep(facts),
    { id: "tunnel", title: "Open the tunnel", why: "The box's desk stays on its own 127.0.0.1; this laptop reaches it through SSH.", kind: "run", commands: [["ssh", "-L", `127.0.0.1:${port}:127.0.0.1:${port}`, facts.dest, "cat"]] },
    { id: "open", title: "Open it", why: "A one-time code signs this browser in to the box's desk.", kind: "open", commands: [onBox(facts, desk, "link")] },
  );
  return steps;
}

const KEY_CHANGED_WHY = "The box answers with a different host key than the one you trusted, so desk won't log in to it to check or clean up. This forgets the machine and its pinned key here.";

function leftoversWhy(facts: Facts): string {
  if (!facts.leftovers && facts.keyChanged) return KEY_CHANGED_WHY;
  if (!facts.leftovers) return "desk checks for a service, a binary, a tunnel or a known_hosts line left behind.";
  if (facts.leftovers.length === 0) return "Nothing is left.";
  return `Still there: ${facts.leftovers.join(", ")}.`;
}

// No backup to copy down until M7's `desk backup`, so deleting the box's data
// is its own step, Skip by default, and auto never runs it.
function removePlan(facts: Facts): Step[] {
  const desk = deskOnBox(facts);
  const tunnelStop: Step = { id: "tunnel-stop", title: "Stop the tunnel", why: "This laptop stops reaching the box's desk.", kind: "run", commands: [] };
  // A box whose key changed is asked nothing. Otherwise the only way to forget
  // a box that was destroyed, or has someone in the middle, would be to trust
  // a stranger's key first.
  if (facts.keyChanged) return [tunnelStop, { id: "leftovers", title: "Forget the machine here", why: leftoversWhy(facts), kind: "run", commands: [] }];
  return [
    tunnelStop,
    { id: "uninstall", title: "Remove the service", why: "desk stops running on the box.", kind: "run", commands: [onBox(facts, desk, "service", "uninstall")] },
    { id: "rm-binary", title: "Delete the desk binary", why: "Skip keeps it on the box.", kind: "run", commands: [onBox(facts, "rm", "-f", INSTALLED_DESK)] },
    { id: "rm-data", title: "Delete desk's data on the box", why: "The box's threads would be gone for good: desk has no backup to copy down yet. Skip keeps them.", kind: "run", commands: [onBox(facts, "rm", "-rf", ".desk")], defaultSkip: true },
    { id: "leftovers", title: "Check what's left", why: leftoversWhy(facts), kind: "run", commands: [onBox(facts, desk, "service", "status", "--json"), onBox(facts, "test", "-e", INSTALLED_DESK)] },
  ];
}

export function setupPlan(kind: SetupKind, facts: Facts): Step[] {
  if (kind === "remove") return removePlan(facts);
  if (kind === "update") return [...installSteps(facts), serviceStep(facts), doctorStep(facts)];
  return addPlan(facts);
}
