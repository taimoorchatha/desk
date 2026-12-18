// The one owner of machine state (docs/spec/cloud.md, Increment 2, FD): the
// setups in progress and the tunnels. The machines themselves are events in
// the log; this holds only what ends with the process. It also fits FB's
// runner and host keys to the shapes FC's setup asks for.
import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { isCompiled } from "../cli/doctor.ts";
import { machineName, parseDest } from "./dest.ts";
import { checkConfig, probeHostKey, writeKnownHosts } from "./known-hosts.ts";
import { boxPort, INSTALLED_DESK, type Facts, type SetupKind } from "./plan.ts";
import { appendMachineEvent, listMachines, newMachineId, portsOfOthers, type Machine, type MachineEventData } from "./records.ts";
import { findRelease } from "./release.ts";
import { startSetup, type Answer, type SetupDeps } from "./setup.ts";
import { knownHostsPath, runRemote } from "./ssh.ts";
import { isPortFree, openTunnel, type Tunnel } from "./tunnel.ts";

export type MachinesDeps = {
  db: Database;
  node: string;
  clock: { tick(): string };
  home: string; // desk's data folder on this laptop
  laptopPort: number;
  version: string;
  release: { checkout: string | null; execPath: string; compiled: boolean };
  ports?: { first: number; last: number }; // the laptop ports machines use
  ssh?: string; // tests point these two at fakes
  keygen?: string;
};
export type MachineState = "setting-up" | "ready" | "connecting" | "offline" | "host-key-changed" | "port-taken" | "failed";
export type Machines = ReturnType<typeof createMachines>;
// signIn: the link an add ends with, or why there is none, shown until the
// code expires. With neither yet, the box is still being asked.
type SignIn = { url?: string; problem?: string; until: number };
// isEndShown: the owner has been shown this setup's end, so asking for the steps again starts afresh.
type Entry = { kind: SetupKind; setup: Awaited<ReturnType<typeof startSetup>>; isSaved: boolean; isEndShown: boolean; signIn?: SignIn };

const DESK_PORTS = { first: 14151, last: 14650 };
const NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
// The box's desk honours a sign-in code for ten minutes.
const LINK_MS = 10 * 60_000;
// The states in which a machine's desk is set up, whether or not it answers now.
const SET_UP: MachineState[] = ["ready", "connecting", "offline"];

// The day in an event's stamp, whose first 13 digits are milliseconds: 16 Dec 2026.
function dayOf(at: string): string {
  return new Date(Number(at.slice(0, 13))).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

// Where this desk runs from, which is where a box's binary is looked for first.
export function thisRelease(moduleDir = import.meta.dir): MachinesDeps["release"] {
  const compiled = isCompiled(moduleDir);
  return { checkout: compiled ? null : resolve(moduleDir, "../.."), execPath: process.execPath, compiled };
}

export function createMachines(deps: MachinesDeps) {
  const { db, home } = deps;
  const setups = new Map<string, Entry>();
  const tunnels = new Map<string, Tunnel>();
  // Machines whose box answered a step with a key other than the pinned one.
  // Only the owner trusting a key again clears the mark.
  const changedKeys = new Set<string>();
  const programs = { ssh: deps.ssh, keygen: deps.keygen };
  const portRange = deps.ports ?? DESK_PORTS;

  const listed = () => listMachines(db).filter((machine) => !machine.removed);
  const find = (id: string) => listed().find((machine) => machine.id === id);

  function record<T extends keyof MachineEventData>(type: T, data: MachineEventData[T]) {
    appendMachineEvent(db, deps.node, deps.clock, type, data);
    // desk's known_hosts is rewritten from the log, so ssh sees a trust or a removal at once.
    if (type === "machine.trusted" || type === "machine.removed") writeKnownHosts(home, listMachines(db));
  }

  async function stopTunnel(id: string) {
    const tunnel = tunnels.get(id);
    tunnels.delete(id);
    await tunnel?.stop();
  }

  // For the setup's tunnel step. A first try that only failed ends the tunnel,
  // so nothing retries behind a step the owner is reading. One that met a
  // changed key or a taken port stays to say why.
  async function openTunnelFor(machine: Machine, port: number): Promise<boolean> {
    await stopTunnel(machine.id);
    const tunnel = openTunnel({ id: machine.id, dest: machine.dest, port }, { home, ssh: deps.ssh });
    tunnels.set(machine.id, tunnel);
    if (await tunnel.firstTry) return true;
    if (tunnel.state() === "port-taken") throw new Error(tunnel.why() ?? `port ${port} is taken on this laptop; free it, then run this step again`);
    if (tunnel.state() === "host-key-changed") throw new Error("the box answered with a different host key than the one you trusted");
    const why = tunnel.why();
    await stopTunnel(machine.id);
    if (why) throw new Error(why);
    return false;
  }

  // A set-up machine keeps a tunnel: opened at start, and again when a setup
  // ends having left none, as a remove stopped after its tunnel step does, or
  // an add whose tunnel step was skipped. A changed key keeps it closed until
  // the owner trusts one.
  function ensureTunnel(machine: Machine | undefined) {
    if (machine?.version === undefined) return;
    if (tunnels.has(machine.id) || changedKeys.has(machine.id)) return;
    tunnels.set(machine.id, openTunnel(machine, { home, ssh: deps.ssh }));
  }

  // Whether the tunnel's own ssh carries this machine's current port right now.
  // A link for that port is safe to hand out only then: with no such ssh,
  // whatever listens on the port gets the box's one-time code.
  function isTunnelUp(machine: Machine): boolean {
    const tunnel = tunnels.get(machine.id);
    return tunnel !== undefined && tunnel.state() === "up" && tunnel.port === machine.port;
  }

  function setupDeps(machine: Machine): SetupDeps {
    const box = { id: machine.id, dest: machine.dest };
    return {
      machine: machine.id,
      run: (words, opts) => runRemote(box, words, { ...opts, home, ssh: deps.ssh }),
      checkConfig: () => checkConfig(machine.dest, programs).then(() => null, (error: Error) => error.message),
      // FB's HostKey in the shape FC's setup shows: FB's fingerprint is FC's sha256.
      probe: async () => {
        const key = await probeHostKey(box, await checkConfig(machine.dest, programs), programs);
        return { keyLine: key.keyLine, type: key.type, sha256: key.fingerprint, yours: key.yours };
      },
      trust: async (key) => {
        record("machine.trusted", { id: machine.id, keyLine: key.keyLine, fingerprint: key.sha256 });
        // The mark leaves with the owner's Trust, and so does a tunnel that stopped at the old pin.
        changedKeys.delete(machine.id);
        if (tunnels.get(machine.id)?.state() === "host-key-changed") await stopTunnel(machine.id);
      },
      findRelease: (os, arch) => findRelease({ version: deps.version, os, arch, home, ...deps.release }),
      openTunnel: (port) => openTunnelFor(machine, port),
      stopTunnel: () => stopTunnel(machine.id),
      tunnelUp: () => tunnels.has(machine.id),
      forget: async () => record("machine.removed", { id: machine.id }),
      listed: () => find(machine.id) !== undefined,
      otherPorts: () => portsOfOthers(db, machine.id),
      // FB's runner always gives an exit code; FC's type also allows none.
      append: (step) => record("machine.step", { ...step, exitCode: step.exitCode ?? -1 }),
    };
  }

  async function begin(kind: SetupKind, machine: Machine) {
    // Every port another machine ever had, removed machines too: see portsOfOthers.
    const otherPorts = portsOfOthers(db, machine.id);
    // An update has no read step: it stands on what the add read.
    const read = { os: machine.read?.os as Facts["os"], arch: machine.read?.arch, user: machine.read?.user };
    // A remove asks nothing of a box whose key changed: it only forgets the machine here.
    const keyChanged = kind === "remove" && stateOf(machine) === "host-key-changed";
    const pin = { knownHosts: knownHostsPath(home), alias: `desk-${machine.id}` };
    const known = { dest: machine.dest, pin, port: machine.port, portRange, laptopPort: deps.laptopPort, otherPorts, ...read, keyChanged };
    const setup = await startSetup(kind, known, setupDeps(machine));
    setups.set(machine.id, { kind, setup, isSaved: false, isEndShown: false });
  }

  // What a finished add or update learnt goes into the log once, so the next
  // desk start knows the box, its desk's version and the port it listens on.
  async function save(id: string, entry: Entry) {
    const isDone = entry.setup.state() === "done";
    if (entry.isSaved || !isDone || entry.kind === "remove") return;
    entry.isSaved = true;
    const facts: Facts = entry.setup.facts;
    // Another machine may have been added since the setup began.
    facts.otherPorts = portsOfOthers(db, id);
    const init = facts.os === "Darwin" ? "launchd" : "systemd";
    if (entry.kind === "add") record("machine.read", { id, os: facts.os!, arch: facts.arch!, user: facts.user!, init });
    const port = boxPort(facts);
    record("machine.ready", { id, port, version: facts.found?.version ?? deps.version });
    // The box's desk moved to another port: the tunnel is reopened for it by ensureTunnel.
    if (tunnels.get(id)?.port !== port) await stopTunnel(id);
  }

  function stateOf(machine: Machine): MachineState {
    const setup = setups.get(machine.id)?.setup.state();
    const tunnel = tunnels.get(machine.id)?.state();
    if (changedKeys.has(machine.id) || tunnel === "host-key-changed") return "host-key-changed";
    if (setup === "running") return "setting-up";
    const isReady = machine.version !== undefined;
    if (!isReady) return setup === "stopped" ? "failed" : "setting-up";
    if (tunnel === "up") return "ready";
    if (tunnel === "port-taken" || tunnel === "connecting") return tunnel;
    return "offline";
  }

  function list() {
    return listed().map((machine) => {
      const { id, name, dest, port, version } = machine;
      // why: the one line a tunnel gives when it won't start, such as a config that gained a forward.
      const why = tunnels.get(id)?.why() ?? undefined;
      return { id, name, dest, port, state: stateOf(machine), why, version, laptopVersion: deps.version };
    });
  }

  async function addOne(destText: string, givenName?: string): Promise<string> {
    const dest = parseDest(destText);
    const machines = listed();
    const twin = machines.find((machine) => machine.dest === dest.text);
    if (twin) throw new Error(`${dest.text} is already a machine here, named ${twin.name}`);
    const names = machines.map((machine) => machine.name);
    const isNameOk = givenName === undefined || (NAME.test(givenName) && !names.includes(givenName));
    if (!isNameOk) throw new Error("a machine's name is up to 24 lowercase letters, digits and dashes, and not one already in use");

    const takenPorts = [deps.laptopPort, ...portsOfOthers(db)];
    let port = portRange.first;
    while (port <= portRange.last && (takenPorts.includes(port) || !(await isPortFree(port)))) port += 1;
    if (port > portRange.last) throw new Error(`no port from ${portRange.first} to ${portRange.last} is free here for another machine`);
    const id = newMachineId();
    record("machine.added", { id, name: givenName ?? machineName(dest.host, names), dest: dest.text, port });
    await begin("add", find(id)!);
    return id;
  }

  // Throws one plain line for the owner when the destination or the name is
  // refused. Adds run one at a time: looking for a free port waits, and a
  // second add checking meanwhile would pass the same destination, name and
  // port checks, as a double click on Add did.
  let lastAdd: Promise<unknown> = Promise.resolve();
  function add(destText: string, givenName?: string): Promise<string> {
    const adding = lastAdd.then(() => addOne(destText, givenName));
    lastAdd = adding.catch(() => {});
    return adding;
  }

  // The setup as the page and the terminal show it: each command as one line.
  function view(id: string) {
    const entry = setups.get(id);
    if (!entry) return null;
    const shown = entry.setup.view();
    entry.isEndShown = entry.setup.state() !== "running";
    const machine = listMachines(db).find((listed) => listed.id === id);
    const trusted = machine?.trusted;
    // A shown link is dropped once its tunnel isn't up: its port may be held by another program.
    if (entry.signIn?.url !== undefined && !(machine && isTunnelUp(machine))) entry.signIn = undefined;
    const signIn = entry.signIn !== undefined && Date.now() < entry.signIn.until ? entry.signIn : undefined;
    const steps = shown.steps.map((step) => {
      const commands = step.commands.map((words) => words.join(" "));
      // A key other than the one trusted before is shown beside it.
      const isNewKey = trusted !== undefined && step.fingerprint !== undefined && step.fingerprint.sha256 !== trusted.fingerprint;
      const previous = isNewKey ? { sha256: trusted.fingerprint, trustedAt: dayOf(trusted.at) } : undefined;
      const openCard = step.kind === "open" ? signIn : undefined;
      const isAsking = openCard !== undefined && openCard.url === undefined && openCard.problem === undefined;
      const state = isAsking ? "running" : step.state;
      return { ...step, commands, exitCode: step.exitCode ?? undefined, previous, url: openCard?.url, why: openCard?.problem ?? step.why, state };
    });
    // Not done while the open card has a link or a reason to show, so the page keeps it up.
    return { ...shown, done: shown.done && signIn === undefined, steps };
  }

  // Returns why the answer is refused, or null.
  async function answer(id: string, step: string, given: Answer, fingerprint?: string): Promise<string | null> {
    const entry = setups.get(id);
    if (!entry) return "no setup is open for that machine";
    const refused = await entry.setup.answer(step, given, fingerprint);
    // A changed key stops the machine's tunnel along with its steps.
    if (entry.setup.state() === "host-key-changed") {
      changedKeys.add(id);
      await stopTunnel(id);
    }
    await save(id, entry);
    if (entry.setup.state() !== "running") ensureTunnel(find(id));
    // An add ends at its open step, which is the sign-in link: reaching it asks the box for one.
    const reachedOpen = entry.kind === "add" && entry.setup.state() === "done" && entry.signIn === undefined;
    if (reachedOpen) {
      const until = Date.now() + LINK_MS;
      // Set before the box is asked: a page reading meanwhile keeps waiting
      // for the link, and a second answer doesn't ask the box again.
      entry.signIn = { until };
      entry.signIn = await open(id).then((url) => ({ url, until }), (error: Error) => ({ problem: error.message, until }));
    }
    return refused;
  }

  // `desk link` on the box. Only its 64-hex code is kept, and the URL is built
  // here, so a box can't send the owner's browser anywhere else. The code
  // reaches the owner's page or terminal and nothing else: no event, no log.
  // Throws one plain line when there is no link to give.
  async function open(id: string): Promise<string> {
    const machine = find(id);
    if (!machine) throw new Error("no such machine");
    const changedKey = `${machine.name} answered with a different host key than the one you trusted; desk won't connect until you check the new key`;
    const state = stateOf(machine);
    if (state === "host-key-changed") throw new Error(changedKey);
    const why = tunnels.get(id)?.why() ?? "its desk opens once its tunnel is up";
    if (state !== "ready") throw new Error(`${machine.name} is ${state.replaceAll("-", " ")}; ${why}`);

    const box = { id, dest: machine.dest };
    const started = Date.now();
    let result = await runRemote(box, [INSTALLED_DESK, "link"], { home, ssh: deps.ssh });
    // A desk the owner installed themselves may be on the box's PATH instead.
    if (result.exitCode === 127) result = await runRemote(box, ["desk", "link"], { home, ssh: deps.ssh });
    record("machine.step", { id, step: "open", exitCode: result.exitCode, ms: Date.now() - started });
    if (result.hostKeyChanged) {
      changedKeys.add(id);
      await stopTunnel(id);
      throw new Error(changedKey);
    }
    const ownLink = new RegExp(`^http://127\\.0\\.0\\.1:${machine.port}/setup\\?code=([0-9a-f]{64})$`);
    const code = result.exitCode === 0 ? result.stdout.trim().match(ownLink)?.[1] : undefined;
    if (!code) throw new Error(`${machine.name}'s desk gave no sign-in link for port ${machine.port} (desk link exited with ${result.exitCode})`);
    // The tunnel can end while the box is asked, and its port then go to another program.
    if (!isTunnelUp(machine)) throw new Error(`${machine.name}'s tunnel stopped while its desk was asked for a link; try again once it is ready`);
    return `http://127.0.0.1:${machine.port}/setup?code=${code}`;
  }

  // The steps the page or the terminal asks to see. A machine that isn't set
  // up, with no setup or one whose end was already shown, gets a fresh add:
  // after a restart or a Stop in the middle of one, and for "Check the new
  // key". A setup that has just ended is shown once first, so a page that is
  // still reading it sees how it ended.
  async function setupOf(id: string) {
    const machine = find(id);
    const isSpent = setups.get(id)?.isEndShown ?? true;
    if (machine && isSpent && !SET_UP.includes(stateOf(machine))) await begin("add", machine);
    return view(id);
  }

  // Returns why the update or remove can't start, or null.
  async function start(kind: "update" | "remove", id: string): Promise<string | null> {
    const machine = find(id);
    if (!machine) return "no such machine";
    // desk never logged in to a box whose key was never trusted, so nothing
    // of desk's is there, and no ssh could reach it to look.
    if (kind === "remove" && !machine.trusted) {
      setups.delete(id);
      record("machine.removed", { id });
      return null;
    }
    if (setups.get(id)?.setup.state() === "running") return `${machine.name} has a setup in progress; finish or stop it first`;
    if (kind === "update" && machine.version === undefined) return `finish setting ${machine.name} up before you update it`;
    await begin(kind, machine);
    return null;
  }

  // At start: desk's known_hosts follows the log, then each set-up machine's tunnel opens.
  function startTunnels() {
    const machines = listed();
    if (machines.length === 0) return;
    writeKnownHosts(home, machines);
    for (const machine of machines) ensureTunnel(machine);
  }

  async function stop() {
    await Promise.all([...tunnels.keys()].map(stopTunnel));
  }

  return { list, add, view, answer, setupOf, start, open, startTunnels, stop };
}
