// How slow the page felt, sent to desk once a minute while the page is
// visible, for metrics.db (docs/spec/pool.md, "Always-on metrics"). Only
// durations in milliseconds leave the page, never what was clicked or typed.
import { postJson } from "./api.ts";

const MINUTE_MS = 60_000;
// The server refuses more than this per series; a busier minute keeps its first ones.
const MAX_SAMPLES = 1000;
// The shortest duration the Event Timing API will report.
const SLOW_EVENT_MS = 16;

function watch(type: string, options: object, onEntry: (entry: PerformanceEntry) => void): PerformanceObserver | null {
  // Long Tasks isn't in every browser: where it is missing, the page reports none.
  if (!PerformanceObserver.supportedEntryTypes?.includes(type)) return null;
  const observer = new PerformanceObserver((list) => list.getEntries().forEach(onEntry));
  observer.observe({ type, ...options });
  return observer;
}

export function startPageMetrics(everyMs: number = MINUTE_MS): () => void {
  let inputDelay: number[] = [];
  let longTasks: number[] = [];

  const keep = (samples: number[], ms: number) => {
    if (samples.length < MAX_SAMPLES) samples.push(ms);
  };
  const observers = [
    // Input delay: from the key or click until its handler began.
    watch("event", { durationThreshold: SLOW_EVENT_MS }, (entry) => keep(inputDelay, (entry as PerformanceEventTiming).processingStart - entry.startTime)),
    watch("longtask", {}, (entry) => keep(longTasks, entry.duration)),
  ];

  const timer = setInterval(() => {
    const body = { inputDelay, longTasks };
    inputDelay = [];
    longTasks = [];
    // Checked before `document`, which a page torn down under the timer no longer has.
    const hasSamples = body.inputDelay.length > 0 || body.longTasks.length > 0;
    if (!hasSamples) return;
    // A hidden page's browser throttles its timers, so what it saw says little about use.
    const isVisible = document.visibilityState === "visible";
    if (!isVisible) return;
    // Numbers about speed are not worth an error shown to the owner.
    postJson("/api/metrics/page", body).catch(() => {});
  }, everyMs);

  return () => {
    clearInterval(timer);
    for (const observer of observers) observer?.disconnect();
  };
}
