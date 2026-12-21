// The workflows run only on GitHub, so these checks hold the rules the owner
// approved for them: what CI runs, where, and that no action can change
// under it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Step = { name?: string; uses?: string; if?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> };
type Job = {
  "runs-on": string;
  if?: string;
  needs?: string;
  environment?: string;
  permissions?: Record<string, string>;
  "continue-on-error"?: boolean;
  steps: Step[];
};
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };

function load(name: string): Workflow {
  return Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows", name), "utf8")) as Workflow;
}

const ci = load("ci.yml");
const release = load("release.yml");
const workflows = [ci, release];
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

// Release signing: the build runs third-party package code, so it must never
// see a secret; only sign-macos, in the release environment, does.
const SIGNING_SECRETS = ["MACOS_CERT_P12", "MACOS_CERT_PASSWORD", "NOTARY_KEY_P8", "NOTARY_KEY_ID", "NOTARY_ISSUER_ID"];
const signJob = release.jobs["sign-macos"]!;
const signStep = (name: string) => signJob.steps.find((step) => step.name === name);

test("the release signs macOS binaries after the build and before the attestations", () => {
  expect(signJob.needs).toBe("build");
  expect(release.jobs["check-macos"]!.needs).toBe("sign-macos");
  expect(release.jobs.attest!.needs).toBe("check-macos");
  expect(release.jobs.release!.needs).toBe("attest");
  expect(signJob["runs-on"]).toStartWith("macos-");
  expect(signJob.environment).toBe("release");
  expect(signJob.permissions).toEqual({ contents: "read" });
});

test("only sign-macos mentions a secret, and only in a step's env", () => {
  for (const [name, job] of Object.entries(release.jobs)) {
    const text = JSON.stringify(job);
    if (name !== "sign-macos") {
      expect(text).not.toContain("secrets.");
      expect(job.environment).toBeUndefined();
      for (const secret of SIGNING_SECRETS) expect(text).not.toContain(secret);
      continue;
    }
    for (const step of job.steps) {
      expect(step.run ?? "").not.toContain("secrets.");
      expect(JSON.stringify(step.with ?? {})).not.toContain("secrets.");
    }
  }
  const usedSecrets = signJob.steps.flatMap((step) => Object.values(step.env ?? {})).join("\n");
  for (const secret of SIGNING_SECRETS) expect(usedSecrets).toContain(`secrets.${secret} }}`);
});

test("sign-macos signs with the hardened runtime and the repo's entitlements", () => {
  const sign = signStep("Sign the macOS binaries")?.run ?? "";
  for (const flag of ["--timestamp", "--options runtime", "--entitlements scripts/macos-entitlements.plist", '--sign "Developer ID Application"']) {
    expect(sign).toContain(flag);
  }
  expect(sign).toContain("codesign --verify --strict");
  const notarize = signStep("Notarize the macOS binaries")?.run ?? "";
  expect(notarize).toContain("ditto -c -k");
  expect(notarize).toContain("xcrun notarytool submit");
  expect(notarize).toContain("--wait");
  expect(notarize).toContain('if [ "$status" = Accepted ]; then continue; fi');
  expect(notarize).toContain("xcrun notarytool log");
});

test("the entitlements grant the JIT and nothing else", () => {
  const plist = readFileSync(join(import.meta.dir, "../scripts/macos-entitlements.plist"), "utf8");
  const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]);
  expect(keys).toEqual(["com.apple.security.cs.allow-jit"]);
});

test("secrets go only to files in RUNNER_TEMP, and an always() step deletes them and the keychain", () => {
  const writers = signJob.steps.filter((step) => step.run?.includes("base64 --decode"));
  expect(writers.length).toBe(2);
  for (const step of writers) {
    expect(step.run).toStartWith("umask 077\n");
    for (const line of step.run!.split("\n").filter((text) => text.includes("base64 --decode"))) {
      expect(line).toMatch(/> "\$work\/[\w.-]+"$/);
    }
  }
  const cleanup = signStep("Delete the keychain and the secrets");
  expect(cleanup?.if).toBe("always()");
  expect(cleanup?.run).toContain('security delete-keychain "$RUNNER_TEMP/signing/signing.keychain-db"');
  expect(cleanup?.run).toContain('rm -rf "$RUNNER_TEMP/signing"');
  const stepNames = signJob.steps.map((step) => step.name);
  const lastSecretStep = Math.max(...signJob.steps.map((step, index) => (step.env ? index : -1)));
  expect(stepNames.indexOf("Delete the keychain and the secrets")).toBeGreaterThan(lastSecretStep);
  for (const step of signJob.steps) expect(step.run ?? "").not.toMatch(/echo "?\$(MACOS|NOTARY)_/);
});

// The doctor runs the build's code, so it runs in a job of its own: the VM
// that held the signing secrets never runs third-party package code.
test("the signed arm64 binary runs desk doctor in a job that never held a secret", () => {
  const check = release.jobs["check-macos"]!;
  expect(check.environment).toBeUndefined();
  expect(check.permissions).toEqual({ contents: "read" });
  expect(check["runs-on"]).toStartWith("macos-");
  const doctor = check.steps.find((step) => step.name === "Run the signed arm64 binary's doctor");
  expect(doctor?.run).toContain("doctor --port");
  // An artifact loses the exec bit, so the binary must be made runnable first.
  const run = doctor?.run ?? "";
  expect(run.indexOf('chmod +x "$binary"')).toBeGreaterThan(-1);
  expect(run.indexOf('chmod +x "$binary"')).toBeLessThan(run.indexOf('"$binary" --version'));
  const download = check.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
  expect(download?.with?.name).toBe("dist-signed");
  const signNames = signJob.steps.map((step) => step.name);
  expect(signNames).not.toContain("Run the signed arm64 binary's doctor");
  expect(signNames).not.toContain("Install ripgrep");
});

test("signing writes SHASUMS256.txt again, and attest and release use the signed binaries", () => {
  const sums = signStep("Write SHASUMS256.txt again");
  expect(sums?.run).toContain("shasum -a 256 desk-*");
  const upload = signJob.steps.at(-1)!;
  expect(upload.uses).toStartWith("actions/upload-artifact@");
  expect(upload.with?.name).toBe("dist-signed");
  for (const job of [release.jobs.attest!, release.jobs.release!]) {
    const download = job.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
    expect(download?.with?.name).toBe("dist-signed");
  }
  expect(release.jobs.attest!.steps.map((step) => step.run)).toContain("sha256sum -c SHASUMS256.txt");
});

// Runs the real check, so a release without every secret stops and names them.
test("a missing signing secret fails the job and is named", () => {
  const check = signStep("Check every signing secret is set")!;
  expect(Object.keys(check.env ?? {}).sort()).toEqual([...SIGNING_SECRETS].sort());
  const run = (env: Record<string, string>) =>
    Bun.spawnSync(["bash", "-e", "-c", check.run!], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });

  const partial = run({ MACOS_CERT_P12: "x", NOTARY_KEY_ID: "y", NOTARY_ISSUER_ID: "" });
  expect(partial.exitCode).toBe(1);
  expect(partial.stderr.toString()).toContain("missing signing secrets in the release environment: MACOS_CERT_PASSWORD NOTARY_KEY_P8 NOTARY_ISSUER_ID");
  const all = Object.fromEntries(SIGNING_SECRETS.map((name) => [name, "set"]));
  expect(run(all).exitCode).toBe(0);
});

// A release is tested like CI: with rg installed and the sandbox required, so
// tests that need either run instead of skipping.
test("the release's test job installs rg and bwrap and requires the sandbox", () => {
  const steps = release.jobs.test!.steps;
  const install = steps.find((step) => step.name === "Install bubblewrap, zenity and ripgrep");
  expect(install?.run).toContain("bubblewrap");
  expect(install?.run).toContain("ripgrep");
  const run = steps.find((step) => step.name === "Test, with the sandbox required");
  expect(run?.env).toEqual({ DESK_REQUIRE_SANDBOX: "1" });
  expect(run?.run).toStartWith("bun test");
});
