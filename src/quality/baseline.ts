// A gate must not make the model fix what was already broken. When a gate
// run has errors, each failing check runs once more on the files as they
// were at the base checkpoint, and an error found there too is marked
// pre-existing. A clean run never pays for this, and the base's answer is
// kept, so the next gate on the same base doesn't pay twice.
// See docs/spec/quality.md, "Pre-existing findings".
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { checkFolders } from "../sandbox/check-policy.ts";
import { secretsAtTop } from "../sandbox/secret-files.ts";
import type { CheckOutcome, CheckResult, Finding } from "./check.ts";
import { expandArgv } from "./definitions.ts";
import { findingKey, type GateRun, type Job, keepResult, planChecks, refusedBy, resultKey, runCommand, runJobs, type RunDeps } from "./run.ts";

// exportBase writes the files of a checkpoint into an empty folder. Only the
// checkpoint runner may run git on the shadow repo, so the caller brings it.
export type BaselineDeps = RunDeps & { exportBase: (commit: string, folder: string) => Promise<void> };

// A checkpoint leaves these out, so the base's copy borrows the workspace's.
const DEPENDENCY_FOLDERS = ["node_modules", ".venv"];

const isError = (finding: Finding) => finding.severity === "error";

// What a failing check says about the base: only about the files it failed
// on, or about the whole project when it takes no file list. Undefined when
// the owner's rules wouldn't let that command run, or the gate run has no
// time left for it.
async function atBase(job: Job, gate: GateRun, deps: BaselineDeps, failed: string[], runDeadline: number): Promise<CheckOutcome | undefined> {
  const check = job.check!;
  const { argv } = check.definition;
  const line = expandArgv(argv, { files: failed, tests: failed, tmp: "{tmp}" }).join(" ");
  if (refusedBy(gate.rules, line)) return undefined;
  const key = resultKey(job, gate.base, line);
  const kept = deps.results.get(key);
  if (kept) return kept;
  if (Date.now() >= runDeadline) return undefined;
  const run = `${gate.run}-base`;
  const { runTmp } = checkFolders(gate.workspace, run, job.id);
  try {
    // The copy sits in the check's own run folder, the one place besides the
    // workspace its sandbox can read.
    const copy = join(runTmp, "base");
    mkdirSync(copy, { recursive: true });
    await deps.exportBase(gate.base, copy);
    // A checkpoint records secret files (.env, keys), and on Linux nothing
    // hides one that sits in the run folder. No check may read them, so the
    // copy's top level has none, as the workspace's has none for a check.
    const secrets = secretsAtTop(copy);
    for (const path of [...secrets.files, ...secrets.folders]) rmSync(path, { recursive: true, force: true });
    for (const name of DEPENDENCY_FOLDERS) {
      const isBorrowed = existsSync(join(gate.workspace, name)) && !existsSync(join(copy, name));
      if (isBorrowed) symlinkSync(join(gate.workspace, name), join(copy, name));
    }
    const there = failed.filter((path) => existsSync(join(copy, path)));
    const takesFiles = argv.includes("{files}") || argv.includes("{tests}");
    const deadline = Math.min(Date.now() + job.seconds * 1000, runDeadline);
    const spot = { run, workspace: gate.workspace, cwd: copy, deadline, signal: gate.signal };
    // When none of the failing files existed at the base, nothing was broken there.
    const nothingThere = takesFiles && there.length === 0;
    const outcome: CheckOutcome = nothingThere ? { status: "passed", summary: "no problems", findings: [] } : await runCommand(check, { files: there, tests: there }, spot);
    keepResult(deps.results, key, outcome);
    return outcome;
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

// Marks each error of a failed command check "pre-existing" or "new". When
// the base can't be asked (no export, a timeout there), the errors stay
// unmarked, which the gate reads as new. Either way the check's time counts
// what the base took.
async function marked(result: CheckResult, job: Job, gate: GateRun, deps: BaselineDeps, runDeadline: number): Promise<CheckResult> {
  if (result.status !== "failed" || !job.check) return result;
  const paths = result.findings.filter(isError).flatMap((finding) => (finding.path && !isAbsolute(finding.path) ? [finding.path] : []));
  const started = Date.now();
  const base = await atBase(job, gate, deps, [...new Set(paths)], runDeadline).catch(() => undefined);
  const ms = result.ms + (Date.now() - started);
  const baseAnswered = base?.status === "passed" || base?.status === "failed";
  if (!base || !baseAnswered) return { ...result, ms };
  const brokenBefore = new Set(base.findings.filter(isError).map(findingKey));
  const findings = result.findings.map((finding): Finding => {
    if (!isError(finding)) return finding;
    return { ...finding, status: brokenBefore.has(findingKey(finding)) ? "pre-existing" : "new" };
  });
  return { ...result, findings, ms };
}

// One gate run's checks, with every error said to be new or pre-existing.
export async function runGateChecks(gate: GateRun, deps: BaselineDeps): Promise<CheckResult[]> {
  const runDeadline = Date.now() + gate.seconds * 1000;
  const jobs = await planChecks(gate, deps, runDeadline);
  const results = await runJobs(jobs, gate, deps, runDeadline);
  return Promise.all(results.map((result, index) => marked(result, jobs[index]!, gate, deps, runDeadline)));
}
