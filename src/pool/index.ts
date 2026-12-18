// The pool as desk starts it: the sampler, and the pool.state frame the meter
// shows (pool.md, "What you see"). The frame is live only: it is sent when it
// changes, never stored, and a new socket is given the latest one.
import type { Bus } from "../bus.ts";
import { INPUT_DELAY_SERIES } from "../http/metrics.ts";
import type { Metrics } from "../store/metrics.ts";
import type { PoolState } from "../types.ts";
import { LOOP_SERIES } from "./loop-monitor.ts";
import { recordSamplerMetrics } from "./sample-metrics.ts";
import { createSampler, type Sample, type SamplerDeps } from "./sampler.ts";
import { cpuPercent, strainOf, SWAP_WINDOW_SAMPLES } from "./strain.ts";
import { commandWatch, type Watch } from "./watch.ts";

// Less than this is a command waiting on something, not using a core.
const MIN_CORES_TO_SHOW = 0.1;
const RECENT_ROLLUP_MS = 2 * 60_000;

export function poolFrame(sample: Sample, recent: Sample[], watch: Watch, metrics?: Metrics): PoolState {
  const newest = (series: string, field: "p99" | "p95") => metrics?.read(series, sample.at - RECENT_ROLLUP_MS).at(-1)?.[field];
  const { strain, reason } = strainOf({
    recent,
    commandsRunning: watch.running(),
    loopP99Ms: newest(LOOP_SERIES, "p99"),
    inputDelayP95Ms: newest(INPUT_DELAY_SERIES, "p95"),
  });
  // Rounded up, so a chat that uses part of a core says 1
  const cores: Record<string, number> = {};
  for (const [thread, used] of watch.coresByThread()) if (used >= MIN_CORES_TO_SHOW) cores[thread] = Math.ceil(used);
  const { memory } = sample;
  return {
    type: "pool.state",
    strain,
    reason,
    deskPercent: Math.round(((sample.cpu.desk + sample.cpu.commands) / sample.logicalCores) * 100),
    totalPercent: Math.round(cpuPercent(sample)),
    memoryPercent: Math.round(((memory.totalBytes - memory.availableBytes) / memory.totalBytes) * 100),
    commands: watch.running(),
    cores,
  };
}

export function startPool(deps: { home: string; bus: Bus; metrics?: Metrics; watch?: Watch; sampler?: SamplerDeps }) {
  const watch = deps.watch ?? commandWatch;
  let frame: PoolState | undefined;
  let sent = "";

  function onSample(sample: Sample) {
    frame = poolFrame(sample, sampler.recent(SWAP_WINDOW_SAMPLES), watch, deps.metrics);
    const text = JSON.stringify(frame);
    if (text === sent) return;
    sent = text;
    deps.bus.publish(frame);
  }
  const sampler = createSampler({ ...deps.sampler, commandsCores: watch.commandsCores, diskPaths: () => [deps.home, ...watch.workspaces()], onSample });
  const rollups = deps.metrics ? recordSamplerMetrics(sampler, deps.metrics) : undefined;
  // One sample now, so a tab that opens in the first 2 s has a frame to be given
  sampler.tick();
  sampler.start();

  return {
    frame: () => frame,
    stop() {
      sampler.stop();
      rollups?.stop();
    },
  };
}
