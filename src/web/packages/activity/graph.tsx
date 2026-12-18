// One graph of the last hour, drawn as an SVG line from numbers. It holds no
// text from the model, only the figures the server counted.
// A type only: the server file behind it must not be bundled into the page.
import type { Point } from "../../../pool/hour.ts";

export type Line = { label: string; points: Point[]; className: string };
type GraphProps = { title: string; unit: string; lines: Line[]; now: number; ceiling: number; budget?: number };

const HOUR_MS = 3_600_000;
const WIDTH = 300;
const HEIGHT = 80;

export function Graph({ title, unit, lines, now, ceiling, budget }: GraphProps) {
  const values = lines.flatMap((line) => line.points.map((point) => point.value));
  const top = Math.max(ceiling, ...values);
  const x = (at: number) => (Math.min(Math.max(at - (now - HOUR_MS), 0), HOUR_MS) / HOUR_MS) * WIDTH;
  const y = (value: number) => HEIGHT - (value / top) * HEIGHT;
  // One reading is a point, which a line doesn't show, so it is drawn as a short stroke
  const drawn = (points: Point[]) => (points.length === 1 ? [{ at: points[0]!.at - HOUR_MS / 75, value: points[0]!.value }, ...points] : points);
  const shown = lines.filter((line) => line.points.length > 0);
  const summary = shown.map((line) => `${line.label}: now ${Math.round(line.points.at(-1)!.value)}${unit}, peak ${Math.round(Math.max(...line.points.map((p) => p.value)))}${unit}`).join("; ");
  return (
    <figure className="activity-graph">
      <figcaption>{title}</figcaption>
      {shown.length === 0 ? (
        <p className="activity-empty">No readings yet.</p>
      ) : (
        <>
          <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={`${title}, last hour. ${summary}`} preserveAspectRatio="none">
            {budget !== undefined && <line className="graph-budget" x1={0} x2={WIDTH} y1={y(budget)} y2={y(budget)} />}
            {shown.map((line) => (
              <polyline key={line.label} className={line.className} fill="none" points={drawn(line.points).map((p) => `${x(p.at).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ")} />
            ))}
          </svg>
          <p className="activity-note">
            {summary}. Scale 0 to {Math.round(top)}{unit}{budget === undefined ? "" : `; the dashed line is ${budget}${unit}, where desk says strained`}.
          </p>
        </>
      )}
    </figure>
  );
}
