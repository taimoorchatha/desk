// `desk remote`: the terminal's way in to the owner's other machines
// (docs/spec/cloud.md, Increment 2). The running desk does the work; this
// asks it over link.sock, the owner-only socket `desk link` uses, and shows
// what it answers. A setup prints each step with its exact commands and
// waits for the owner's answer, as Settings → Machines does with buttons.
// An error is thrown as one plain line for main.ts to print.
import { createInterface, type Interface } from "node:readline";
import { askMachines } from "../http/machines.ts";
import { parseDest } from "../machines/dest.ts";

export type RemoteCommand = { verb: "add" | "ls" | "open" | "update" | "remove"; target?: string; name?: string };
export type Terminal = { print: (line: string) => void; ask: (question: string) => Promise<string>; openBrowser: (signInUrl: string) => void };
type Ask = (path: string, body?: unknown) => Promise<any>;
type Listed = { id: string; name: string; dest: string; port: number; state: string; why?: string; version?: string };
type Key = { type: string; sha256: string; yours: string };
type Step = { id: string; title: string; why: string; kind: string; commands: string[]; state: string; fingerprint?: Key; previous?: { sha256: string; trustedAt: string }; url?: string };
type SetupView = { current: string | null; done: boolean; steps: Step[]; output: string };

const POLL_MS = 500;
const SET_UP = ["ready", "connecting", "offline"];
const YOURS: Record<string, string> = {
  matches: "It matches the key your own ssh already trusts.",
  differs: "It DIFFERS from the key your own ssh trusts: stop unless you know why.",
};

// desk builds the sign-in URL itself from the box's code. The terminal checks
// its shape again, so nothing else is ever handed to the browser opener.
const SIGN_IN = /^http:\/\/127\.0\.0\.1:\d+\/setup\?code=[0-9a-f]{64}$/;

function openInBrowser(signInUrl: string) {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    Bun.spawn([opener, signInUrl]);
  } catch {
    // No opener on this machine: the link is printed, and the owner opens it.
  }
}

// One reader for the whole command, so answers piped in ahead aren't lost.
// A closed stdin answers "", and only an explicit yes ever runs a step.
let reader: Interface | undefined;
let answerPending = (_reply: string) => {};
function askOnStdin(question: string): Promise<string> {
  if (!reader) {
    reader = createInterface({ input: process.stdin, output: process.stdout });
    reader.on("close", () => answerPending(""));
  }
  const open = reader;
  return new Promise((resolve) => {
    answerPending = resolve;
    open.question(question, (reply) => resolve(reply.trim()));
  });
}

async function list(ask: Ask, terminal: Terminal) {
  const { machines } = (await ask("")) as { machines: Listed[] };
  if (machines.length === 0) terminal.print("No machines yet. Add one with `desk remote add [user@]host`.");
  for (const machine of machines) {
    const version = machine.version ? `desk ${machine.version}` : "desk not set up";
    terminal.print(`${machine.name}  ${machine.dest}  ${machine.state.replaceAll("-", " ")}  port ${machine.port}  ${version}`);
    if (machine.why) terminal.print(`  ${machine.why}`);
  }
}

async function findMachine(ask: Ask, name: string): Promise<Listed> {
  const { machines } = (await ask("")) as { machines: Listed[] };
  const machine = machines.find((each) => each.name === name);
  if (!machine) throw new Error(`no machine is named ${JSON.stringify(name)}; \`desk remote ls\` lists them`);
  return machine;
}

function showSignIn(url: unknown, terminal: Terminal) {
  if (typeof url !== "string" || !SIGN_IN.test(url)) throw new Error("desk gave no sign-in link for the box");
  terminal.print(`Open this in your browser. It works once, within 10 minutes:\n  ${url}`);
  terminal.openBrowser(url);
}

// Shows the step and returns the owner's answer to it. Nothing but an
// explicit y, or yes for a host key, lets desk go on.
async function askAbout(step: Step, terminal: Terminal): Promise<{ answer: string; fingerprint?: string }> {
  terminal.print(`\n${step.title}\n  ${step.why}`);
  for (const command of step.commands) terminal.print(`  $ ${command}`);
  if (step.kind === "you-run") {
    const reply = await terminal.ask("desk won't run that. Run it yourself in another terminal, then type y (anything else stops): ");
    return { answer: reply === "y" ? "ran" : "stop" };
  }
  const key = step.fingerprint;
  if (step.kind === "trust" && key) {
    const before = step.previous;
    if (before) terminal.print(`  The box answered with a different host key than the one you trusted on ${before.trustedAt} (was ${before.sha256}).\n  If you didn't rebuild or reinstall it, someone may be in the middle.`);
    terminal.print(`  ${key.type} ${key.sha256}\n  ${YOURS[key.yours] ?? "Your own ssh hasn't seen this host."}`);
    terminal.print("  Check it on the box, through a way in you already trust: ssh-keygen -lf /etc/ssh/ssh_host_<type>_key.pub");
    const reply = await terminal.ask("Trust this key? Type yes to trust it (anything else stops): ");
    return reply === "yes" ? { answer: "trust", fingerprint: key.sha256 } : { answer: "stop" };
  }
  const reply = await terminal.ask(step.state === "failed" ? "It failed. Run it again? [y runs, s skips, anything else stops] " : "Run it? [y runs, s skips, anything else stops] ");
  if (reply === "y") return { answer: "run" };
  return { answer: reply === "s" ? "skip" : "stop" };
}

// Shows a setup step by step and sends the owner's answers, until it ends.
async function follow(ask: Ask, id: string, terminal: Terminal) {
  let printed = "";
  let isListed = false;
  let hasStopped = false;
  let view = (await ask(`/${id}/setup`)) as SetupView;
  while (true) {
    const step = view.steps.find((each) => each.id === view.current);
    if (step?.state === "running") {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      view = await ask(`/${id}/setup`);
      continue;
    }
    if (!isListed) terminal.print(view.steps.map((each, i) => `${i + 1}. ${each.title}`).join("\n"));
    isListed = true;
    // The output is its last 200 lines: print what came since the last look.
    const fresh = view.output.startsWith(printed) ? view.output.slice(printed.length) : view.output;
    if (fresh.trim() !== "") terminal.print(fresh.trim());
    printed = view.output;

    if (!step) return terminal.print("Done.");
    if (step.kind === "open") {
      terminal.print(`\n${step.title}\n  ${step.why}`);
      return showSignIn(step.url, terminal);
    }
    if (view.done) {
      // A setup the owner didn't stop ended itself, which a changed host key does.
      const { machines } = (await ask("")) as { machines: Listed[] };
      const machine = machines.find((each) => each.id === id);
      const hasChangedKey = !hasStopped && machine?.state === "host-key-changed";
      if (!hasChangedKey) return terminal.print("Stopped.");
      throw new Error(`${machine.name} answered with a different host key than the one you trusted. desk won't connect. If you rebuilt or reinstalled it, run \`desk remote add ${machine.dest}\` to check the new key. Otherwise someone may be in the middle. \`desk remote remove ${machine.name}\` forgets it here without logging in.`);
    }
    const given = await askAbout(step, terminal);
    hasStopped = given.answer === "stop";
    // The answer comes back with the setup as it now stands; a refusal is shown, and the setup read again.
    view = await ask(`/${id}/answer`, { step: step.id, ...given }).catch((error: Error) => {
      terminal.print(`desk: ${error.message}`);
      return ask(`/${id}/setup`);
    });
  }
}

async function add(ask: Ask, command: RemoteCommand, terminal: Terminal) {
  // Refused here, before anything is asked of desk or of ssh.
  const dest = parseDest(command.target!).text;
  const { machines } = (await ask("")) as { machines: Listed[] };
  const known = machines.find((each) => each.dest === dest);
  if (known && SET_UP.includes(known.state)) throw new Error(`${dest} is already set up as ${known.name}; \`desk remote open ${known.name}\` opens it`);
  // Adding a machine again goes on with its setup: after a stop, a restart or a changed host key.
  const id = known ? known.id : (await ask("", { dest, name: command.name })).id;
  return follow(ask, id, terminal);
}

export async function runRemoteCommand(command: RemoteCommand, socketPath: string, terminal: Terminal = { print: console.log, ask: askOnStdin, openBrowser: openInBrowser }) {
  const ask: Ask = (path, body) => askMachines(socketPath, path, body);
  if (command.verb === "ls") return list(ask, terminal);
  if (command.verb === "add") return add(ask, command, terminal);
  const machine = await findMachine(ask, command.target!);
  if (command.verb === "open") return showSignIn((await ask(`/${machine.id}/open`, {})).url, terminal);
  // A machine whose key was never trusted has no steps: desk just forgets it.
  const view = await ask(`/${machine.id}/${command.verb}`, {});
  if (!view.steps) return terminal.print(`Forgot ${machine.name}.`);
  return follow(ask, machine.id, terminal);
}
