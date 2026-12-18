// The last hour's graphs: plain SVG lines from numbers, with the figures also as words.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Graph } from "../../src/web/packages/activity/graph.tsx";
import { HourSection } from "../../src/web/packages/activity/hour.tsx";
import { activity } from "./activity-kit.tsx";

const HOUR = 3_600_000;
const NOW = 10 * HOUR;
const line = { label: "delay", className: "graph-line", points: [{ at: NOW - HOUR, value: 0 }, { at: NOW - HOUR / 2, value: 50 }, { at: NOW, value: 25 }] };

test("a line runs from the hour's start to now, higher for a bigger number", () => {
  const html = renderToStaticMarkup(<Graph title="Loop" unit=" ms" now={NOW} ceiling={100} lines={[line]} />);
  expect(html).toContain('points="0.0,80.0 150.0,40.0 300.0,60.0"');
  expect(html).toContain("delay: now 25 ms, peak 50 ms");
});

test("the budget is a dashed line at its height, and a peak past the scale makes the scale grow", () => {
  const html = renderToStaticMarkup(<Graph title="Loop" unit=" ms" now={NOW} ceiling={100} budget={50} lines={[{ ...line, points: [{ at: NOW, value: 200 }] }]} />);
  expect(html).toContain('class="graph-budget" x1="0" x2="300" y1="60" y2="60"');
  expect(html).toContain("Scale 0 to 200 ms");
  // A single reading is still drawn, as a short stroke ending at it
  expect(html).toContain('points="296.0,0.0 300.0,0.0"');
});

test("a graph with no readings says so, and the section has the four graphs of the hour", () => {
  expect(renderToStaticMarkup(<Graph title="CPU" unit="%" now={NOW} ceiling={100} lines={[{ ...line, points: [] }]} />)).toContain("No readings yet.");
  const html = renderToStaticMarkup(<HourSection hour={activity.hour} now={NOW} />);
  for (const title of ["CPU", "Memory used", "event-loop delay", "input delay"]) expect(html).toContain(title);
  expect(renderToStaticMarkup(<HourSection hour={null} now={NOW} />)).toBe("");
});
