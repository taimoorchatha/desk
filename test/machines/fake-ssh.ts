// A stand-in for ssh and ssh-keygen, so tests never reach a real host. Each
// fake lives in its own folder: it records every run's argv, environment and
// stdin to runs.jsonl, and answers from scenario.json.
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// knownHostsLine is written into the -o UserKnownHostsFile= path, and log
// into the -E file, where ssh writes its own messages.
export type Scenario = { exitCode?: number; stdout?: string; stderr?: string; log?: string; knownHostsLine?: string; noKeyWhenTypeAsked?: boolean; keysByType?: Record<string, string>; hang?: boolean; ignoreTerm?: boolean };
export type Run = { argv: string[]; env: Record<string, string>; stdin: string };

// runSsh limits the environment, so the folder reaches the fake as its first argument.
export function makeFake(name = "ssh") {
  const dir = mkdtempSync(join(tmpdir(), "desk-fake-ssh-"));
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${import.meta.path}' '${dir}' "$@"\n`);
  chmodSync(path, 0o755);
  return {
    path,
    answer(scenario: Scenario) {
      writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario));
    },
    runs(): Run[] {
      const file = join(dir, "runs.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Run);
    },
  };
}

if (import.meta.main) {
  const [dir, ...argv] = process.argv.slice(2) as [string, ...string[]];
  const scenarioFile = join(dir, "scenario.json");
  const scenario: Scenario = existsSync(scenarioFile) ? JSON.parse(readFileSync(scenarioFile, "utf8")) : {};
  const stdin = await Bun.stdin.text();
  appendFileSync(join(dir, "runs.jsonl"), JSON.stringify({ argv, env: process.env, stdin }) + "\n");

  const knownHosts = argv.find((arg) => arg.startsWith("UserKnownHostsFile="));
  // Only the probe, which pins nothing, is shown a key: the pinned file is never written.
  const isProbe = argv.includes("StrictHostKeyChecking=accept-new");
  // A box that holds no key of the type a probe asks for shows nothing then.
  const typeAsked = argv.find((arg) => arg.startsWith("HostKeyAlgorithms="))?.split("=")[1];
  const isKeyShown = !(scenario.noKeyWhenTypeAsked && typeAsked !== undefined);
  const keyLine = typeAsked !== undefined && scenario.keysByType ? scenario.keysByType[typeAsked] : scenario.knownHostsLine;
  if (keyLine && knownHosts && isProbe && isKeyShown) appendFileSync(knownHosts.split("=")[1]!, keyLine + "\n");
  const logFile = argv.includes("-E") ? argv[argv.indexOf("-E") + 1] : undefined;
  if (scenario.log && logFile) appendFileSync(logFile, scenario.log);
  if (scenario.hang) {
    if (scenario.ignoreTerm) process.on("SIGTERM", () => {});
    // Ends on its own, so a run killed before its cleanup leaves no ssh behind.
    setTimeout(() => process.exit(0), 120_000);
  } else {
    await Bun.write(Bun.stdout, scenario.stdout ?? "");
    await Bun.write(Bun.stderr, scenario.stderr ?? "");
    process.exit(scenario.exitCode ?? 0);
  }
}
