import type { Hour } from "../../../pool/hour.ts";
import { Graph } from "./graph.tsx";

export function HourSection({ hour, now }: { hour: Hour | null; now: number }) {
  if (!hour) return null;
  const main = "graph-line";
  const second = "graph-line graph-second";
  return (
    <section className="activity-section">
      <h2>The last hour</h2>
      <div className="activity-graphs">
        <Graph title="CPU" unit="%" now={now} ceiling={100} lines={[{ label: "whole machine", points: hour.cpuPercent, className: main }, { label: "desk and its commands", points: hour.deskPercent, className: second }]} />
        <Graph title="Memory used" unit="%" now={now} ceiling={100} lines={[{ label: "memory", points: hour.memoryPercent, className: main }]} />
        <Graph title="desk's event-loop delay (p99)" unit=" ms" now={now} ceiling={hour.budgets.loopP99Ms * 2} budget={hour.budgets.loopP99Ms} lines={[{ label: "delay", points: hour.loopP99Ms, className: main }]} />
        <Graph title="The page's input delay (p95)" unit=" ms" now={now} ceiling={hour.budgets.inputDelayP95Ms * 2} budget={hour.budgets.inputDelayP95Ms} lines={[{ label: "delay", points: hour.inputDelayP95Ms, className: main }]} />
      </div>
    </section>
  );
}
