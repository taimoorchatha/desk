// The workflows run only on GitHub, so these checks hold the rules the owner
// approved for them: what CI runs, where, and that no action can change
// under it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Step = { name?: string; uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> };
type Job = { "runs-on": string; if?: string; needs?: string; "continue-on-error"?: boolean; steps: Step[] };
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };

function load(name: string): Workflow {
  return Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows", name), "utf8")) as Workflow;
}

const ci = load("ci.yml");
const workflows = [ci, load("release.yml")];
const allSteps = workflows.flatMap((workflow) => Object.values(workflow.jobs).flatMap((job) => job.steps));
const MAIN_SUITE = "bun test --timeout 20000 --path-ignore-patterns='test/perf/**'";
const TIMING_SUITE = "bun test --timeout 20000 test/perf";
const testStep = (job: Job) => job.steps.find((step) => step.run?.startsWith("bun test"));

test("every action is pinned to a commit, not a tag that can move", () => {
  const actions = allSteps.filter((step) => step.uses !== undefined);
  expect(actions.length).toBeGreaterThan(0);
  for (const step of actions) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
});

test("every workflow uses the same Bun", () => {
  const versions = allSteps.filter((step) => step.uses?.startsWith("oven-sh/setup-bun@")).map((step) => step.with?.["bun-version"]);
  expect(new Set(versions)).toEqual(new Set(["1.4.5"]));
});

test("CI runs on every push and every pull request", () => {
  expect(ci.on).toEqual({ push: null, pull_request: null });
});

test("the Linux job runs the suite but the timing tests, with bubblewrap required", () => {
  const linux = ci.jobs.linux!;
  expect(linux["runs-on"]).toStartWith("ubuntu-");
  expect(linux.if).toBeUndefined();
  const runs = linux.steps.map((step) => step.run ?? "");
  expect(runs.some((run) => run.includes("apt-get install") && run.includes("bubblewrap"))).toBe(true);
  expect(runs).toContain("bun run typecheck");
  const tests = testStep(linux);
  expect(tests?.env?.DESK_REQUIRE_SANDBOX).toBe("1");
  expect(tests?.run).toBe(MAIN_SUITE);
});

test("the macOS job runs only on pushes to main, after Linux passes", () => {
  const macos = ci.jobs.macos!;
  expect(macos["runs-on"]).toStartWith("macos-");
  expect(macos.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
  expect(macos.needs).toBe("linux");
  const tests = testStep(macos);
  expect(tests?.env?.DESK_REQUIRE_SANDBOX).toBe("1");
  expect(tests?.run).toBe(MAIN_SUITE);
});

// A timing miss on a small runner must not skip the build, install and doctor
// steps or hold back macOS, yet it must still turn CI red.
test("the timing tests run in their own Linux job, with bubblewrap required", () => {
  const timing = ci.jobs.timing!;
  expect(timing["runs-on"]).toBe(ci.jobs.linux!["runs-on"]);
  expect(timing.if).toBeUndefined();
  expect(timing.needs).toBeUndefined();
  const tests = testStep(timing);
  expect(tests?.run).toBe(TIMING_SUITE);
  expect(tests?.env?.DESK_REQUIRE_SANDBOX).toBe("1");
  const userns = (job: Job) => job.steps.find((step) => step.name === "Let bwrap make user namespaces")?.run;
  expect(userns(timing)).toBeDefined();
  expect(userns(timing)).toBe(userns(ci.jobs.linux!));
});

// Without rg, search scans in JavaScript, and the heavy walk chats can't
// finish a turn in the timing test's window on any machine.
test("the timing job installs ripgrep, as the owner's Mac has it", () => {
  const installs = ci.jobs.timing!.steps.map((step) => step.run ?? "").filter((run) => run.includes("apt-get install"));
  expect(installs.some((run) => run.includes("ripgrep"))).toBe(true);
});

test("no CI job or step hides a failure or retries tests", () => {
  for (const job of Object.values(ci.jobs)) {
    expect(job["continue-on-error"]).toBeUndefined();
    for (const step of job.steps) {
      expect(step).not.toHaveProperty("continue-on-error");
      expect(step.run ?? "").not.toContain("--retry");
    }
  }
});

test("both jobs install the built binary from a local server and run its doctor, the same way", () => {
  const lastThree = (job: Job) => job.steps.slice(-3).map((step) => step.run);
  const [build, install, doctor] = lastThree(ci.jobs.linux!);
  expect(build).toStartWith("bun scripts/build.ts");
  expect(install).toContain("DESK_DOWNLOAD_BASE=http://127.0.0.1:");
  expect(install).toContain("sh install.sh");
  expect(doctor).toContain('"$RUNNER_TEMP/home/.local/bin/desk" doctor');
  expect(lastThree(ci.jobs.macos!)).toEqual([build, install, doctor]);
});

// test/bench/edit.test.ts checks out HEAD~1, which a one-commit clone lacks.
// On a pull request HEAD is the merge commit, and HEAD~1 its first parent.
test("every CI checkout fetches the parent commit too", () => {
  const checkouts = Object.values(ci.jobs).flatMap((job) => job.steps).filter((step) => step.uses?.startsWith("actions/checkout@"));
  expect(checkouts.length).toBeGreaterThan(0);
  for (const step of checkouts) expect(step.with?.["fetch-depth"]).toBe(2);
});

// Bun's YAML parser keeps the last of two equal keys, but GitHub refuses the
// whole file, so a repeated key under one parent must fail here.
test("no workflow repeats a key under the same parent", () => {
  const repeats: string[] = [];
  for (const name of ["ci.yml", "release.yml"]) {
    const lines = readFileSync(join(import.meta.dir, "../.github/workflows", name), "utf8").split("\n");
    // The keys seen so far at each indent; a list item starts a fresh map.
    const seen: Set<string>[] = [];
    for (const line of lines) {
      const key = line.match(/^( *)(- )?([\w-]+):/);
      if (!key) continue;
      const startsItem = key[2] !== undefined;
      const depth = key[1]!.length + (startsItem ? 2 : 0);
      seen.splice(depth + (startsItem ? 0 : 1));
      const here = (seen[depth] ??= new Set());
      if (here.has(key[3]!)) repeats.push(`${name}: ${key[3]}`);
      here.add(key[3]!);
    }
  }
  expect(repeats).toEqual([]);
});
