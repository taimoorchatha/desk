// One setup of one machine: its facts, the owner's answers, and each step run
// through an injected runner (docs/spec/cloud.md, FC commit 3). Every answer
// from the box is checked before it becomes a fact, so nothing the box says
// reaches a later command unchecked. Output stays in memory, never in the log.
import { z } from "zod";
import { boxPort, INSTALLED_DESK, newUploadName, setupPlan, type Facts, type SetupKind, type Step } from "./plan.ts";
import type { ReleaseFound, ReleaseMissing } from "./release.ts";

export type RemoteResult = { exitCode: number | null; stdout: string; stderr: string; hostKeyChanged: boolean; timedOut: boolean };
// FB's runRemote, already bound to this machine.
export type RunRemote = (words: string[], opts?: { stdinFile?: string; timeoutMs?: number }) => Promise<RemoteResult>;
export type ProbedKey = { keyLine: string; type: string; sha256: string; yours: string };
export type MachineStep = { id: string; step: string; exitCode: number | null; ms: number };

export type SetupDeps = {
  machine: string;
  run: RunRemote;
  checkConfig: () => Promise<string | null>; // why `ssh -G` refuses the destination, or null
  probe: () => Promise<ProbedKey>;
  trust: (key: ProbedKey) => Promise<void>;
  findRelease: (os: string, arch: string) => Promise<ReleaseFound | ReleaseMissing>;
  openTunnel: (port: number) => Promise<boolean>; // true once the tunnel answers
  stopTunnel: () => Promise<void>;
  tunnelUp: () => boolean;
  forget: () => Promise<void>; // appends machine.removed, which also clears its known_hosts line
  listed: () => boolean; // whether the machine is still in the fold
  otherPorts: () => number[]; // every port another machine ever had, read when asked
  append: (data: MachineStep) => void;
};

export type Answer = "run" | "skip" | "stop" | "trust" | "ran" | "auto";
export type SetupState = "running" | "done" | "stopped" | "host-key-changed";
type StepState = "pending" | "waiting" | "running" | "done" | "skipped" | "failed";
type Outcome = "ok" | "wait" | "failed";

const UNAME = /^(Linux|Darwin) (x86_64|aarch64|arm64)$/;
const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,31}$/;
const VERSION = /^desk (\d+\.\d+\.\d+)$/;
const statusShape = z.strictObject({
  installed: z.boolean(), running: z.boolean(), port: z.number().int().min(1).max(65535).nullable(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/), linger: z.boolean().nullable(),
});
// JSON escapes like \u001b decode to real control characters after the runner
// has cleaned the output, so doctor's text must carry none but newline and tab.
const plainText = z.string().regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f]*$/);
const doctorShape = z.array(z.strictObject({ name: plainText, ok: z.boolean(), detail: plainText, fix: plainText.optional() }));
const HASH = /^([0-9a-f]{64})(\s|$)/;
const MAX_LINES = 200;
const BOX_LINE = "| ";
// Every later step stands on these: config refuses risky SSH settings, login
// proves your key works, and read supplies the facts later commands use.
const UNSKIPPABLE = ["config", "login", "read"];
const UPLOAD_MS = 30 * 60_000; // about 100 MB over a slow home uplink
const UNCHECKED = "maybe a service, a binary and data on the box, which desk couldn't check";

function parseJson<T>(shape: z.ZodType<T>, text: string, what: string): T {
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {
    // Not JSON: the shape check below refuses it.
  }
  const parsed = shape.safeParse(value);
  if (!parsed.success) throw new Error(`${what} answered in a shape desk doesn't know`);
  return parsed.data;
}

// The box said the port is taken, so the next one free here and among this
// laptop's machines; the owner sees it and runs the step again.
function nextFreePort(facts: Facts): number {
  let port = facts.port + 1;
  while (port === facts.laptopPort || facts.otherPorts.includes(port)) port += 1;
  if (port > facts.portRange.last) throw new Error("no port is left in the range desk uses for machines");
  return port;
}

// The words after `ssh <dest>`, exactly as the plan shows them.
const boxWords = (step: Step) => step.commands.map((line) => line.slice(2));

export async function startSetup(kind: SetupKind, known: Omit<Facts, "upload">, deps: SetupDeps) {
  const facts: Facts = { ...known, upload: newUploadName() };
  const states = new Map<string, { state: StepState; exitCode?: number | null }>();
  const output: string[] = [];
  let state: SetupState = "running";
  let auto = false;
  let busy = false;
  let current: string | null = null;
  let probed: ProbedKey | null = null;
  let lastExit: number | null = null;

  const plan = () => setupPlan(kind, facts);
  const currentStep = () => plan().find((step) => step.id === current);
  const isOver = () => state !== "running";

  // `prefix` marks what the box printed, so a box can't pass its lines off as
  // desk's own steps and messages (A1-17).
  function keep(text: string, prefix = "") {
    if (text === "") return;
    // Sliced first: a 1 MB stream of newlines would overflow push's arguments.
    output.push(...text.replace(/\n$/, "").split("\n").slice(-MAX_LINES).map((line) => prefix + line));
    output.splice(0, Math.max(0, output.length - MAX_LINES));
  }

  // An error's first line is desk's. Its later lines may carry what the box
  // sent (doctor's details, ssh's stderr before any key is trusted), so they
  // are marked like the rest of the box's output (A1-17).
  function keepError(title: string, error: unknown) {
    const [first = "", ...rest] = (error as Error).message.split("\n");
    keep(`${title}: ${first}`);
    keep(rest.join("\n"), BOX_LINE);
  }

  // auto ends with the setup it was turned on for.
  function end(final: SetupState) {
    state = final;
    auto = false;
  }

  async function remote(words: string[], opts?: { stdinFile?: string; timeoutMs?: number }): Promise<RemoteResult> {
    keep(`$ ssh ${facts.dest} ${words.join(" ")}`);
    const result = await deps.run(words, opts);
    lastExit = result.exitCode;
    keep(result.stdout, BOX_LINE);
    keep(result.stderr, BOX_LINE);
    if (result.hostKeyChanged) {
      end("host-key-changed");
      throw new Error("the box answered with a different host key than the one you trusted");
    }
    if (result.timedOut) throw new Error("timed out");
    return result;
  }

  async function mustRun(words: string[], opts?: { stdinFile?: string; timeoutMs?: number }) {
    const result = await remote(words, opts);
    if (result.exitCode !== 0) throw new Error(`${words.join(" ")} exited with ${result.exitCode}`);
    return result;
  }

  async function read(step: Step): Promise<Outcome> {
    const [uname, id, installedVersion, pathVersion] = boxWords(step);
    const system = (await mustRun(uname!)).stdout.trim().match(UNAME);
    if (!system) throw new Error("uname -sm answered something other than Linux or Darwin on x86_64, aarch64 or arm64");
    const user = (await mustRun(id!)).stdout.trim();
    if (!USER.test(user)) throw new Error("id -un answered something that isn't a user name");

    let found: Facts["found"];
    for (const words of [installedVersion!, pathVersion!]) {
      const answer = await remote(words);
      if (answer.exitCode !== 0) continue;
      const version = answer.stdout.trim().match(VERSION);
      if (!version) throw new Error(`${words.join(" ")} didn't answer exactly "desk X.Y.Z"`);
      const desk = words[0]!;
      const status = await remote([desk, "service", "status", "--json"]);
      const isService = status.exitCode === 0;
      found = { desk, version: version[1]!, status: isService ? parseJson(statusShape, status.stdout, "service status --json") : null };
      break;
    }
    Object.assign(facts, { os: system[1], arch: system[2], user, found });
    return "ok";
  }

  async function runEach(step: Step): Promise<Outcome> {
    for (const words of boxWords(step)) await mustRun(words);
    return "ok";
  }

  async function boxLeftovers(step: Step): Promise<string[]> {
    const [status, binary] = boxWords(step);
    const left: string[] = [];
    const statusAnswer = await remote(status!);
    // With the binary deleted, status can't answer; the uninstall step's own result stands in.
    let isServiceGone = states.get("uninstall")?.state === "done";
    if (statusAnswer.exitCode === 0) isServiceGone = !parseJson(statusShape, statusAnswer.stdout, "service status --json").installed;
    if (!isServiceGone) left.push("the service");
    if ((await remote(binary!)).exitCode !== 1) left.push(INSTALLED_DESK);
    return left;
  }

  // Runs the box's checks first, while desk's known_hosts still trusts the box;
  // forgetting the machine clears that line. A box whose key changed isn't asked.
  async function leftovers(step: Step): Promise<Outcome> {
    const left = facts.keyChanged ? [UNCHECKED] : await boxLeftovers(step);
    if (deps.tunnelUp()) left.push("the tunnel");
    await deps.forget();
    if (deps.listed()) left.push("the machine's record and its known_hosts line");
    facts.leftovers = left;
    return "ok";
  }

  const handlers: Record<string, (step: Step) => Promise<Outcome>> = {
    config: async () => {
      const refused = await deps.checkConfig();
      if (refused) throw new Error(refused);
      return "ok";
    },
    "host-key": async () => {
      await deps.trust(probed!);
      return "ok";
    },
    login: runEach,
    read,
    sandbox: async () => {
      facts.sandbox = (await remote(["bwrap", "--version"])).exitCode === 0;
      return facts.sandbox ? "ok" : "wait";
    },
    linger: async () => {
      const answer = await remote(["loginctl", "show-user", facts.user!, "--property=Linger"]);
      facts.linger = answer.stdout.trim() === "Linger=yes";
      return facts.linger ? "ok" : "wait";
    },
    release: async () => {
      facts.release = await deps.findRelease(facts.os!, facts.arch!);
      return "kind" in facts.release ? "wait" : "ok";
    },
    upload: async (step) => {
      const [mkdir, dd] = boxWords(step);
      await mustRun(mkdir!);
      await mustRun(dd!, { stdinFile: (facts.release as ReleaseFound).file, timeoutMs: UPLOAD_MS });
      return "ok";
    },
    check: async (step) => {
      const [hash, chmod, move] = boxWords(step);
      const answer = await remote(hash!);
      const boxHash = answer.exitCode === 0 ? answer.stdout.match(HASH)?.[1] : undefined;
      if (boxHash !== (facts.release as ReleaseFound).sha256) {
        await remote(["rm", "-f", hash!.at(-1)!]);
        throw new Error("checksum mismatch, nothing installed");
      }
      await mustRun(chmod!);
      await mustRun(move!);
      return "ok";
    },
    service: async (step) => {
      const answer = await remote(boxWords(step)[0]!);
      if (answer.exitCode === 3) {
        const next = nextFreePort(facts);
        keep(`port ${facts.port} is taken on the box; the next free one is ${next}`);
        facts.port = next;
        return "wait";
      }
      if (answer.exitCode !== 0) throw new Error(`service install exited with ${answer.exitCode}`);
      return "ok";
    },
    doctor: async (step) => {
      const answer = await remote(boxWords(step)[0]!);
      const checks = parseJson(doctorShape, answer.stdout, "doctor --json");
      // Model lines (the credentials and each provider) are the owner's to fix in Settings.
      const isModelLine = (name: string) => name === "model" || name.startsWith("provider ");
      const failing = checks.filter((check) => !isModelLine(check.name) && !check.ok);
      if (failing.length > 0) throw new Error(`not ready: ${failing.map((check) => `${check.name}: ${check.detail}`).join("; ")}`);
      return "ok";
    },
    "tunnel-stop": async () => {
      await deps.stopTunnel();
      return "ok";
    },
    uninstall: runEach,
    "rm-binary": runEach,
    "rm-data": runEach,
    leftovers,
    tunnel: async () => {
      const isUp = await deps.openTunnel(boxPort(facts));
      if (!isUp) throw new Error("the tunnel didn't open");
      return "ok";
    },
  };

  async function probeKey(step: Step) {
    // The probe is a real ssh and can outlast an answer's wait; until then the
    // step is running, not a question the owner could answer.
    states.set(step.id, { state: "running" });
    try {
      probed = await deps.probe();
      states.delete(step.id);
    } catch (error) {
      keepError(step.title, error);
      states.set(step.id, { state: "failed" });
    }
  }

  // The next step not yet finished becomes current. The open step is FD's: the
  // setup's own work ends there.
  async function advance() {
    const isFinished = (id: string) => ["done", "skipped"].includes(states.get(id)?.state ?? "");
    const next = plan().find((step) => !isFinished(step.id));
    current = next?.id ?? null;
    if (!next || next.kind === "open") return end("done");
    if (next.kind === "trust") await probeKey(next);
  }

  async function runOne(step: Step): Promise<Outcome> {
    const started = Date.now();
    // Not the list from when the setup began: a machine added since owns its port.
    facts.otherPorts = deps.otherPorts();
    lastExit = null;
    states.set(step.id, { state: "running" });
    let outcome: Outcome = "failed";
    try {
      outcome = await handlers[step.id]!(step);
    } catch (error) {
      // A failed step stays current, so the owner can run it again or stop.
      keepError(step.title, error);
    }
    // lastExit is the last command's: a clean-up that worked after the check
    // that failed, or a read that found no desk (127) on a step that went well.
    // So a failed step is never logged as 0, and a step that went well always is.
    const exitCode = outcome === "ok" ? 0 : outcome === "failed" ? lastExit || 1 : lastExit ?? 0;
    deps.append({ id: deps.machine, step: step.id, exitCode, ms: Date.now() - started });
    const stepState = outcome === "ok" ? "done" : outcome === "wait" ? "waiting" : "failed";
    states.set(step.id, { state: stepState, exitCode });
    if (outcome === "ok" && !isOver()) await advance();
    return outcome;
  }

  // "Run the remaining steps without asking" runs only plain run steps.
  async function continueAuto() {
    while (auto && !isOver()) {
      const step = currentStep();
      const mayRun = step?.kind === "run" && !step.defaultSkip;
      if (!mayRun || (await runOne(step)) !== "ok") return;
    }
  }

  // Returns why an answer is refused, or null.
  async function answer(stepId: string, given: Answer, fingerprint?: string): Promise<string | null> {
    if (isOver()) return "this setup has ended";
    if (busy) return "a step is running";
    const step = currentStep();
    if (!step || step.id !== stepId) return `${stepId} isn't the current step`;
    if (given === "stop") {
      end("stopped");
      return null;
    }

    const fitsRun = (given === "run" || given === "skip") && step.kind === "run";
    const fitsYouRun = given === "ran" && step.kind === "you-run";
    const fitsTrust = given === "trust" && step.kind === "trust";
    // Run on a trust step only probes again, after a failed probe; trusting
    // still takes a "trust" answer that names the key this probe shows.
    const reprobes = given === "run" && step.kind === "trust" && probed === null;
    if (!(fitsRun || fitsYouRun || fitsTrust || reprobes || given === "auto")) return `${given} doesn't answer a ${step.kind} step`;
    const isShownKey = probed !== null && fingerprint === probed.sha256;
    if (given === "trust" && !isShownKey) return "that isn't the key desk showed you";
    if (given === "skip" && UNSKIPPABLE.includes(step.id)) return `desk can't go on without ${step.id}`;

    busy = true;
    try {
      if (reprobes) {
        await probeKey(step);
        return null;
      }
      if (given === "auto") auto = true;
      if (given === "skip") {
        states.set(step.id, { state: "skipped" });
        await advance();
      }
      const runsNow = given === "run" || given === "ran" || given === "trust";
      if (runsNow && (await runOne(step)) !== "ok") return null;
      await continueAuto();
      return null;
    } finally {
      busy = false;
    }
  }

  function view() {
    const steps = plan().map((step) => {
      const known = states.get(step.id);
      const state = known?.state ?? (step.id === current ? "waiting" : "pending");
      const fingerprint = step.kind === "trust" && probed ? { type: probed.type, sha256: probed.sha256, yours: probed.yours } : undefined;
      return { ...step, state, exitCode: known?.exitCode, fingerprint };
    });
    return { kind, auto, current, done: isOver(), steps, output: output.join("\n") };
  }

  await advance();
  return { facts, state: () => state, answer, view };
}
