// The one interface every quality check has, from tsc to a reviewer agent,
// and the one shape of what a check finds. See docs/spec/quality.md,
// "Extensibility: a check is a package".
import type { QualityConfig } from "./config.ts";

export type Severity = "error" | "warning" | "info";

export type Finding = {
  severity: Severity;
  message: string; // one line
  path?: string; // workspace-relative when inside the workspace
  line?: number;
  column?: number;
  rule?: string; // "TS2322", "no-unused-vars", "CWE-79"
  detail?: string; // a failure scenario or a failing assertion; at most 2,000 characters
  status?: "new" | "pre-existing" | "flaky" | "confirmed" | "refuted" | "unsure" | "disputed";
};

// error: the check itself broke. Only "failed" with error findings ever starts a fix round.
export type CheckStatus = "passed" | "failed" | "blocked" | "timeout" | "skipped" | "error";

export type CheckOutcome = {
  status: CheckStatus;
  summary: string; // "3 errors in 2 files"
  findings: Finding[];
  tail?: string; // the last 30 lines of raw output when nothing parsed
};

export type CheckResult = CheckOutcome & { check: string; ms: number };

export type Applies = { found: string }; // "node_modules/.bin/tsc", shown in Settings

export type DiffLine = { path: string; line: number; text: string };

export type CheckInput = {
  workspace: string;
  base: string; // the checkpoint the change is measured from
  changed: string[];
  scope: "changed" | "all";
  applies: Applies;
  added: DiffLine[]; // line numbers in the changed file
  removed: DiffLine[]; // line numbers in the base file
  testsFailing?: boolean; // the gate's previous run in this execution had failing tests
  config: QualityConfig; // the effective quality.json for this workspace, read at this gate
};

export type SpawnResult = { stdout: string; stderr: string; code: number | null };

export type CheckCtx = {
  // A property, not a method: test/sandbox/audit.test.ts flags any spawn call
  // outside src/sandbox/, and only run.ts (DB 4) gives a check its spawner.
  spawn: (argv: string[]) => Promise<SpawnResult>; // under the check's policy, with its deadline
  read: (path: string) => Promise<string>; // contained like read_file
  signal: AbortSignal;
  deadline: number;
  tmp: string;
};

export type QualityCheck = {
  id: string; // [a-z0-9-]{1,32}, because it appears in the gate's note
  title: string;
  tags: string[]; // "@typecheck", "@lint", "@tests", "@format", "@rules", "@edit", "@review", or the owner's own
  writes?: boolean;
  applies(workspace: string): Promise<Applies | null>; // null: not here
  run(input: CheckInput, ctx: CheckCtx): Promise<CheckOutcome>;
};
