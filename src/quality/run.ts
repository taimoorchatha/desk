// Runs quality checks: each in the sandbox under checkPolicy, with a deadline,
// its output read by a parser. Nothing here decides what happens next; the
// gate (DD) does. See docs/spec/quality.md, "The sandbox for checks".
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { type CheckpointDeps, changedSince } from "../checkpoints/git.ts";
import { decideWithThread } from "../permissions/rules.ts";
import { checkFolders, checkPolicy, spawnCheck } from "../sandbox/check-policy.ts";
import { isSecretEnvName } from "../sandbox/index.ts";
import { insideWorkspace, readChecked } from "../tools/paths.ts";
import { allowedEnv } from "../tools/run-command.ts";
import type { PermissionRule } from "../types.ts";
import type { CheckCtx, CheckInput, CheckOutcome, CheckResult, DiffLine, Finding, QualityCheck } from "./check.ts";
import { qualityChecks } from "./checks.ts";
import { effectiveConfig } from "./config.ts";
import { type CheckDefinition, expandArgv } from "./definitions.ts";
import { detectChecks } from "./detect.ts";
import { parseOutput, summarize } from "./parsers.ts";

// A command check ready to run. `binary` is the program detection found for
// argv[0]; without it argv[0] is looked up on PATH.
export type CommandCheck = { id: string; definition: CheckDefinition; binary?: string };
export type Places = { files: string[]; tests: string[] };
// Where and until when one check runs. `run` names its folders. `cwd` is the
// workspace unless the check runs on a copy of it (the baseline's export).
export type RunSpot = { run: string; workspace: string; cwd?: string; deadline: number; signal?: AbortSignal };

// The check wrote the report, so a huge one, a link or a pipe is not read.
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
// What the sandbox refusing something looks like in a check's output: a
// socket or a write to the read-only workspace (EPERM on macOS, EROFS on
// Linux), or a name that can't resolve with the network off.
const DENIED = /\bEPERM\b|Operation not permitted|\bEROFS\b|Read-only file system|\bENOTFOUND\b|\bEAI_AGAIN\b|\bENETUNREACH\b|Could not resolve host|Network is unreachable/i;
// Bun loads .env files by itself and, on macOS, says only "EPERM" when it
// may not read one. run_command tells the model as much; a check has nobody
// to adjust it, so its summary has to name the likely cause.
const ENV_HINT =
  "This folder has a .env file that desk hides from checks, and Bun and other tools that load .env files themselves fail on it. " +
  "If that is why, add --no-env-file to this check's argv in quality.json.";

const isError = (finding: Finding) => finding.severity === "error";

// The same finding in two runs, whatever line it moved to.
export function findingKey(finding: Finding): string {
  return [finding.path, finding.rule, finding.message].join("\0");
}

function readReport(file: string): string | undefined {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  const isPlainFile = stats?.isFile() === true && stats.size <= MAX_REPORT_BYTES;
  return isPlainFile ? readChecked(file).toString("utf8") : undefined;
}

const denialIn = (text: string) => DENIED.exec(text)?.[0];
const denialOf = (finding: Finding) => denialIn(`${finding.message}\n${finding.detail ?? ""}`);

// A check the sandbox stopped is blocked, not failed, so the model is never
// asked to fix the sandbox. Each error is judged by its own text: when only
// some were stopped, those become warnings and the check still fails on the
// rest, so one test that opens a port never hides the real failures beside
// it. The raw output is judged only when the check gave no error to read.
// The match is on text the workspace controls: a test can make itself
// blocked, which only costs it a fix round.
function blockedIfDenied(outcome: CheckOutcome, printed: string): CheckOutcome {
  const didNotPass = outcome.status === "failed" || outcome.status === "error";
  if (!didNotPass) return outcome;
  const errors = outcome.findings.filter(isError);
  const denials = errors.length > 0 ? errors.map(denialOf) : [denialIn(printed)];
  const denial = denials.find((found) => found !== undefined);
  if (denial === undefined) return outcome;
  const everyErrorWasDenied = !denials.includes(undefined);
  if (everyErrorWasDenied) return { ...outcome, status: "blocked", summary: `blocked by the sandbox (${denial}); checks run with the workspace read-only and no network` };
  const findings = outcome.findings.map((finding): Finding => {
    const wasDenied = isError(finding) && denialOf(finding) !== undefined;
    return wasDenied ? { ...finding, severity: "warning", message: `blocked by the sandbox: ${finding.message}` } : finding;
  });
  return { ...outcome, summary: summarize(findings), findings };
}

// One run of a command check: spawn, wait, read its output. The run folder
// is deleted afterwards, whatever happened.
export async function runCommand(check: CommandCheck, places: Places, spot: RunSpot): Promise<CheckOutcome> {
  const { id, definition } = check;
  const { runTmp, cacheDir } = checkFolders(spot.workspace, spot.run, id);
  const started = Date.now();
  try {
    const argv = expandArgv(definition.argv, { ...places, tmp: runTmp });
    if (check.binary) argv[0] = check.binary;
    const cwd = spot.cwd ?? spot.workspace;
    const ownEnv = Object.entries(definition.env ?? {}).map(([name, value]) => [name, value.replaceAll("{cache}", cacheDir)]);
    const env = { ...allowedEnv(), TMPDIR: runTmp, ...Object.fromEntries(ownEnv) };
    const policy = checkPolicy(spot.workspace, runTmp, cacheDir);
    const ran = await spawnCheck(argv, policy, { cwd, env, deadline: spot.deadline, signal: spot.signal });
    if (ran.timedOut) {
      const seconds = Math.round((Date.now() - started) / 1000);
      return { status: "timeout", summary: `timed out after ${seconds} s and was killed`, findings: [] };
    }
    const report = definition.report ? readReport(join(runTmp, definition.report)) : undefined;
    const parsed = parseOutput(definition.parser, { check: id, stdout: ran.stdout, stderr: ran.stderr, report, code: ran.code, workspace: cwd, severity: definition.severity ?? "error" });
    const outcome = blockedIfDenied(parsed, `${ran.stdout}\n${ran.stderr}`);
    if (outcome.status !== "blocked") return outcome;
    const hasHiddenEnv = readdirSync(cwd, { withFileTypes: true }).some((entry) => !entry.isDirectory() && isSecretEnvName(entry.name));
    return hasHiddenEnv ? { ...outcome, summary: `${outcome.summary}. ${ENV_HINT}` } : outcome;
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

// Test files that failed run once more, without the others. A test that
// passes then is flaky: a warning, and a warning never starts a fix round.
export async function runWithRetry(check: CommandCheck, places: Places, spot: RunSpot, rules: GateRun["rules"]): Promise<CheckOutcome> {
  const first = await runCommand(check, places, spot);
  const runsNamedTests = check.definition.tags.includes("@tests") && check.definition.argv.includes("{tests}");
  const failedPaths = first.findings.filter(isError).flatMap((finding) => (finding.path && !isAbsolute(finding.path) ? [finding.path] : []));
  const failedFiles = [...new Set(failedPaths)];
  if (first.status !== "failed" || !runsNamedTests || failedFiles.length === 0) return first;
  // The files to run again come from the check's own output, so this command
  // line is one the owner's rules have not been asked about yet.
  const again = { files: [], tests: failedFiles };
  const line = expandArgv(check.definition.argv, { ...again, tmp: "{tmp}" }).join(" ");
  if (refusedBy(rules, line)) return first;
  const second = await runCommand(check, again, { ...spot, run: `${spot.run}-again` });
  const secondIsAnAnswer = second.status === "passed" || second.status === "failed";
  if (!secondIsAnAnswer) return first;
  const stillFailing = new Set(second.findings.filter(isError).map(findingKey));
  // A failure only the second run has is most likely the same test saying it
  // differently (a duration, a random port), so its file keeps its errors.
  const firstKeys = new Set(first.findings.map(findingKey));
  const saidDifferently = new Set(second.findings.filter((finding) => isError(finding) && !firstKeys.has(findingKey(finding))).map((finding) => finding.path));
  const findings = first.findings.map((finding): Finding => {
    const wasRunAgain = isError(finding) && finding.path !== undefined && failedFiles.includes(finding.path);
    const isFlaky = wasRunAgain && !stillFailing.has(findingKey(finding)) && !saidDifferently.has(finding.path);
    return isFlaky ? { ...finding, severity: "warning", status: "flaky" } : finding;
  });
  return { status: findings.some(isError) ? "failed" : "passed", summary: summarize(findings), findings };
}

// A code check (house rules) runs in desk's own process. What it reads is
// contained like read_file, and what it spawns goes through the sandbox.
export async function runCode(check: QualityCheck, input: CheckInput, spot: RunSpot): Promise<CheckOutcome> {
  const { runTmp, cacheDir } = checkFolders(spot.workspace, spot.run, check.id);
  const signal = spot.signal ?? new AbortController().signal;
  const env = { ...allowedEnv(), TMPDIR: runTmp };
  const ctx: CheckCtx = {
    spawn: async (argv) => spawnCheck(argv, checkPolicy(spot.workspace, runTmp, cacheDir), { cwd: spot.workspace, env, deadline: spot.deadline, signal }),
    read: async (path) => readChecked(insideWorkspace(spot.workspace, path)).toString("utf8"),
    signal,
    deadline: spot.deadline,
    tmp: runTmp,
  };
  try {
    return await check.run(input, ctx);
  } catch (err) {
    const message = `${check.id} broke: ${err instanceof Error ? err.message : String(err)}`;
    return { status: "error", summary: message, findings: [{ severity: "warning", message }] };
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

// One gate run: the checks a level asks for, on what changed since `base`.
export type GateRun = {
  run: string; // names the run folders: letters, digits, - and _
  workspace: string; // the chat's stored folder
  base: string; // the checkpoint the change is measured from
  tree?: string; // the checkpoint of the files as they are now; without it no result is kept
  tags: string[]; // the level's; a check runs when it has one of them
  tests: "near" | "all"; // near: only test files that touch the change
  seconds: number; // for the whole run: the search for tests, every check, and the baseline
  rules: { owner: PermissionRule[]; thread: PermissionRule[] };
  lines?: { added: DiffLine[]; removed: DiffLine[] }; // the change's lines, for code checks
  testsFailing?: boolean;
  signal?: AbortSignal;
};
// How many gate runs in a row a check has timed out in, by workspace and
// check. It may be lost: desk then only tries a slow check again.
export type Timeouts = Map<string, { hash: string; inARow: number }>;
// What a command check answered on a tree, by resultKey. It may be lost too.
export type Results = Map<string, CheckOutcome>;
export type RunDeps = { timeouts: Timeouts; results: Results; checkpoints?: CheckpointDeps; configFile?: string; path?: string; codeChecks?: QualityCheck[] };

// A check ready for its turn. `line` is the command line the owner's rules
// are asked about, with {tmp} left as written so a rule can name it. `check`
// is set for a command check, whose answer depends only on the files.
export type Job = { id: string; hash: string; line: string; seconds: number; skip?: CheckOutcome; check?: CommandCheck; start: (spot: RunSpot) => Promise<CheckOutcome> };

const CHECK_SECONDS = 60;
const PAUSE_AFTER = 2;
const MAX_RESULTS = 200;
const NO_TESTS = "no tests cover these files";
// By name only: a helper in test/ is not a file a test runner can be given.
const TEST_NAME = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(go|py)$/;
const TEST_GLOBS = ["*.{test,spec}.*", "test_*.py", "*_test.{go,py}", "!**/node_modules/**"];

const skipped = (summary: string): CheckOutcome => ({ status: "skipped", summary, findings: [] });

// A paused check runs again once its definition changes.
export function definitionHash(definition: CheckDefinition): string {
  return createHash("sha1").update(JSON.stringify(definition)).digest("hex");
}

// The same check, written the same way, on the same files gives the same answer.
export function resultKey(job: Job, tree: string, line: string): string {
  return [job.id, job.hash, tree, line].join("\0");
}

// Only an answer is kept: a check that timed out, broke or was blocked runs again.
export function keepResult(results: Results, key: string, outcome: CheckOutcome): void {
  const isAnAnswer = outcome.status === "passed" || outcome.status === "failed";
  if (!isAnAnswer) return;
  results.set(key, outcome);
  if (results.size > MAX_RESULTS) results.delete(results.keys().next().value!);
}

// A check runs only if the owner's rules allow it twice, as `check` and as
// run_command, so it never gets more than a command would. Returns the tool
// whose rules don't allow this command line.
export function refusedBy(rules: GateRun["rules"], line: string): string | undefined {
  const allows = (tool: string) => decideWithThread(rules.owner, rules.thread, { tool, resource: line }) === "allow";
  return ["check", "run_command"].find((tool) => !allows(tool));
}

// "Tests that touch the change": the changed test files, and the test files
// that import a changed file, found by its name with one sandboxed rg. A
// common name (index) finds more than it should, which only runs more tests.
// Undefined when the search itself could not run: rg is optional, and macOS
// ships without it.
async function testsNear(files: string[], spot: RunSpot): Promise<string[] | undefined> {
  const changedTests = files.filter((path) => TEST_NAME.test(path));
  const stems = files.filter((path) => !TEST_NAME.test(path)).map((path) => basename(path).replace(/\.[^.]+$/, ""));
  if (stems.length === 0) return changedTests;
  const names = [...new Set(stems)].map((stem) => stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = `\\b(from|import|require)\\b.*\\b(${names.join("|")})\\b`;
  const argv = ["rg", "--no-config", "--files-with-matches", "-e", pattern, ...TEST_GLOBS.map((glob) => `--glob=${glob}`), "--", "."];
  const { runTmp, cacheDir } = checkFolders(spot.workspace, spot.run, "tests-near");
  try {
    const policy = checkPolicy(spot.workspace, runTmp, cacheDir);
    const ran = await spawnCheck(argv, policy, { cwd: spot.workspace, env: allowedEnv(), deadline: spot.deadline, signal: spot.signal }).catch(() => undefined);
    // rg exits 1 when nothing matches, and prints nothing. bwrap exits 1 too
    // when there is no rg to start, but says so.
    const foundNone = ran?.code === 1 && ran.stderr === "";
    const looked = ran?.code === 0 || foundNone;
    if (!ran || !looked) return undefined;
    const importing = ran.stdout.split("\n").filter(Boolean).map((path) => path.replace(/^\.\//, ""));
    return [...new Set([...changedTests, ...importing])];
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

function commandJob(check: CommandCheck, places: Places, gate: GateRun): Job {
  const { definition } = check;
  const hasNoFiles = definition.argv.includes("{files}") && places.files.length === 0;
  const hasNoTests = definition.argv.includes("{tests}") && places.tests.length === 0 && gate.tests === "near";
  let skip: CheckOutcome | undefined;
  if (definition.writes) skip = skipped("it writes files, and checks run with the workspace read-only");
  else if (hasNoFiles) skip = skipped("no changed file is left to check");
  else if (hasNoTests) skip = { status: "skipped", summary: NO_TESTS, findings: [{ severity: "warning", message: NO_TESTS }] };
  const line = expandArgv(definition.argv, { ...places, tmp: "{tmp}" }).join(" ");
  return { id: check.id, hash: definitionHash(definition), line, seconds: definition.timeout ?? CHECK_SECONDS, skip, check, start: (spot) => runWithRetry(check, places, spot, gate.rules) };
}

// A check never asks: one the owner's rules would ask about is skipped, and
// says so.
async function outcomeOf(job: Job, gate: GateRun, deps: RunDeps, runDeadline: number): Promise<CheckOutcome> {
  if (job.skip) return job.skip;
  const refusing = refusedBy(gate.rules, job.line);
  if (refusing) return skipped(`your rules don't let ${refusing} run \`${job.line}\` without asking, and a check never asks`);
  const resultAt = job.check && gate.tree ? resultKey(job, gate.tree, job.line) : undefined;
  const kept = resultAt ? deps.results.get(resultAt) : undefined;
  if (kept) return kept;
  const pauseKey = `${gate.workspace}\0${job.id}`;
  const earlier = deps.timeouts.get(pauseKey);
  const timeoutsInARow = earlier?.hash === job.hash ? earlier.inARow : 0;
  if (timeoutsInARow >= PAUSE_AFTER) return skipped("paused after two timeouts; run it with `check`, or raise its timeout");
  const deadline = Math.min(Date.now() + job.seconds * 1000, runDeadline);
  const outcome = await job.start({ run: gate.run, workspace: gate.workspace, deadline, signal: gate.signal }).catch((err): CheckOutcome => {
    const message = `${job.id} could not run: ${err instanceof Error ? err.message : String(err)}`;
    return { status: "error", summary: message, findings: [{ severity: "warning", message }] };
  });
  if (outcome.status === "timeout") deps.timeouts.set(pauseKey, { hash: job.hash, inARow: timeoutsInARow + 1 });
  else deps.timeouts.delete(pauseKey);
  if (resultAt) keepResult(deps.results, resultAt, outcome);
  return outcome;
}

// Every check the level's tags select that applies here. No changed file
// means no checks at all. `runDeadline` is when the whole gate run must be
// over: its caller sets it once, so every part of the run shares one clock.
export async function planChecks(gate: GateRun, deps: RunDeps, runDeadline: number): Promise<Job[]> {
  const changed = await changedSince(gate.workspace, gate.base, deps.checkpoints);
  if (changed.length === 0) return [];
  const config = effectiveConfig(gate.workspace, deps.configFile);
  const isWanted = (tags: string[]) => tags.some((tag) => gate.tags.includes(tag));
  const files = changed.filter((path) => existsSync(join(gate.workspace, path)));
  const here = detectChecks(gate.workspace, config.checks, deps.path).filter((found) => found.state !== "missing" && isWanted(config.checks[found.id]!.tags));
  // The search for tests costs a process, so it runs only for a check that takes them.
  const takesTests = gate.tests === "near" && here.some((found) => config.checks[found.id]!.argv.includes("{tests}"));
  const nearSpot = { run: gate.run, workspace: gate.workspace, deadline: runDeadline, signal: gate.signal };
  const near = takesTests ? await testsNear(files, nearSpot) : [];
  // Not knowing which tests are near is no reason to run none: the checks
  // that take tests then run the whole suite, as the "all" mode does.
  const scoped: GateRun = near === undefined ? { ...gate, tests: "all" } : gate;
  const tests = near ?? [];
  const jobs: Job[] = [];
  for (const found of here) {
    const definition = config.checks[found.id]!;
    const check: CommandCheck = { id: found.id, definition };
    const isArgvBinary = (definition.applies?.binary ?? definition.argv[0]) === definition.argv[0];
    if (found.state === "found" && isArgvBinary) check.binary = resolve(gate.workspace, found.found);
    const job = commandJob(check, { files, tests }, scoped);
    jobs.push(found.state === "unreadable" ? { ...job, skip: skipped(found.fix) } : job);
  }
  for (const check of (deps.codeChecks ?? qualityChecks).filter((codeCheck) => isWanted(codeCheck.tags))) {
    const applies = await check.applies(gate.workspace);
    if (!applies) continue;
    const { added = [], removed = [] } = gate.lines ?? {};
    const input: CheckInput = { workspace: gate.workspace, base: gate.base, changed, scope: "changed", applies, added, removed, testsFailing: gate.testsFailing, config };
    jobs.push({ id: check.id, hash: "code", line: check.id, seconds: CHECK_SECONDS, start: (spot) => runCode(check, input, spot) });
  }
  return jobs;
}

// The planned checks, side by side, each result in its job's place.
export function runJobs(jobs: Job[], gate: GateRun, deps: RunDeps, runDeadline: number): Promise<CheckResult[]> {
  return Promise.all(
    jobs.map(async (job) => {
      const started = Date.now();
      const outcome = await outcomeOf(job, gate, deps, runDeadline);
      return { ...outcome, check: job.id, ms: Date.now() - started };
    }),
  );
}

export async function runChecks(gate: GateRun, deps: RunDeps): Promise<CheckResult[]> {
  const runDeadline = Date.now() + gate.seconds * 1000;
  return runJobs(await planChecks(gate, deps, runDeadline), gate, deps, runDeadline);
}
