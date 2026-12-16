// What the quality gate did in one task's thread, read from its events alone
// (quality.md, "Pipeline metrics"), to sit beside CA's metrics. The event
// shapes are quality.md's; DB and DD will define them in src/quality/.
import type { DeskEvent, EventData } from "../../src/types.ts";

type Finding = { severity: "error" | "warning" | "info"; message: string; path?: string; rule?: string; status?: string };
type CheckResult = { check: string; status: string; ms: number; findings: Finding[] };
type QualityRan = { run: string; executionId: string; round: number; results: CheckResult[] };

// Statuses that mean an error isn't the change's to fix, or was shown wrong.
const NOT_LEFT = new Set(["pre-existing", "flaky", "refuted"]);
const COUNTED = ["disputed", "flaky", "pre-existing", "confirmed", "refuted", "unsure"];

export type PipelineMetrics = {
  gateRuns: number;
  rounds: number; // notes the gate sent back to the model
  checkMs: Record<string, number>;
  findings: Record<string, number>; // by "check severity"
  fixed: number; // errors in one gate run gone from the execution's next
  byStatus: Record<string, number>;
  qualityTokens: number; // output and input of steps after an execution's first note
  executions: number;
  endedWithErrors: number; // executions whose last gate run left an error
};

const keyOf = (check: string, finding: Finding) => [check, finding.path, finding.rule, finding.message].join("|");
const errorKeys = (ran: QualityRan) => new Set(ran.results.flatMap((result) => result.findings.filter((f) => f.severity === "error").map((f) => keyOf(result.check, f))));

export function pipelineMetrics(events: DeskEvent[]): PipelineMetrics {
  const m: PipelineMetrics = { gateRuns: 0, rounds: 0, checkMs: {}, findings: {}, fixed: 0, byStatus: {}, qualityTokens: 0, executions: 0, endedWithErrors: 0 };
  const lastRan = new Map<string, QualityRan>();
  let afterNote = false;
  for (const event of events) {
    if (event.type === "execution.started") {
      m.executions++;
      afterNote = false;
    }
    if (event.type === "msg.user" && (event.data as { from?: { quality?: string } }).from?.quality) {
      m.rounds++;
      afterNote = true;
    }
    if (event.type === "msg.assistant" && afterNote) {
      const { usage } = event.data as EventData["msg.assistant"];
      m.qualityTokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    }
    if (event.type !== "quality.ran") continue;
    const ran = event.data as QualityRan;
    m.gateRuns++;
    const previous = lastRan.get(ran.executionId);
    if (previous) {
      const now = errorKeys(ran);
      m.fixed += [...errorKeys(previous)].filter((key) => !now.has(key)).length;
    }
    lastRan.set(ran.executionId, ran);
    for (const result of ran.results) {
      m.checkMs[result.check] = (m.checkMs[result.check] ?? 0) + result.ms;
      for (const finding of result.findings) {
        const bySeverity = `${result.check} ${finding.severity}`;
        m.findings[bySeverity] = (m.findings[bySeverity] ?? 0) + 1;
        if (finding.status && COUNTED.includes(finding.status)) m.byStatus[finding.status] = (m.byStatus[finding.status] ?? 0) + 1;
      }
    }
  }
  for (const ran of lastRan.values()) {
    const findings = ran.results.flatMap((result) => result.findings);
    const isLeft = (f: Finding) => f.severity === "error" && !NOT_LEFT.has(f.status ?? "new");
    if (findings.some(isLeft)) m.endedWithErrors++;
  }
  return m;
}
