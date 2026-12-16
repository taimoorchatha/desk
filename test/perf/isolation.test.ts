// isolation.md's server budget as a test: a light chat beside six heavy mix
// chats stays within 50 ms of idle, and the heavy chats still finish turns.
// The heavy work is the bench's small shape, so each kind can finish a turn
// in 4 s; the full run against every row is bench/isolation/run.ts.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runScenario } from "../../bench/isolation/run.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// Loose enough that a loaded machine doesn't flake them. The code before the
// isolation fixes gave a p99 of 291 to 309 ms, idle + 1.5 s and no heavy turn.
const DELAY_P99_MS = 50;
const OVER_IDLE_MS = 50;
// One 4 s window can land on a burst from another test run on the same Mac.
// The code before the fixes misses by 20 to 40 times, so it fails every attempt.
const ATTEMPTS = 3;

const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

async function measure() {
  const shape = { tabs: 1, secs: 4, small: true };
  const idle = await runScenario({ ...shape, kind: "none", n: 0 });
  const mix = await runScenario({ ...shape, kind: "mix", n: 6 });
  return {
    idleTurnP50: idle.turn.p50,
    turnP50: mix.turn.p50,
    turnP99: mix.turn.p99,
    delayP99: mix.delay.p99,
    longestStall: mix.delay.max,
    frameDelayP99: mix.frameDelay.p99,
    heavyTurns: mix.heavyTurns,
  };
}

type Metrics = Awaited<ReturnType<typeof measure>>;

function meetsBudget(metrics: Metrics) {
  const delayOk = metrics.delayP99 <= DELAY_P99_MS;
  const turnOk = metrics.turnP50 <= metrics.idleTurnP50 + OVER_IDLE_MS;
  const everyHeavyChatTurned = Math.min(...metrics.heavyTurns) >= 1;
  return delayOk && turnOk && everyHeavyChatTurned;
}

test.skipIf(noSandbox)("a light chat beside six heavy ones stays near idle, and every heavy chat finishes a turn", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-perf-home-")));
  try {
    let metrics = await measure();
    console.log(`isolation budget, attempt 1: ${JSON.stringify(metrics)}`);
    for (let attempt = 2; attempt <= ATTEMPTS && !meetsBudget(metrics); attempt++) {
      metrics = await measure();
      console.log(`isolation budget, attempt ${attempt}: ${JSON.stringify(metrics)}`);
    }

    expect(metrics.delayP99).toBeLessThanOrEqual(DELAY_P99_MS);
    expect(metrics.turnP50).toBeLessThanOrEqual(metrics.idleTurnP50 + OVER_IDLE_MS);
    expect(Math.min(...metrics.heavyTurns)).toBeGreaterThanOrEqual(1);
  } finally {
    rmSync(process.env.HOME!, { recursive: true, force: true });
    process.env.HOME = savedHome;
  }
}, 60_000);
