// Calibrating the judge against the owner, once (quality.md, "The judge"):
// about 30 pairs labelled blind, then Cohen's kappa between the judge and the
// owner, with its interval. Below 0.6 the judge's numbers are greyed out.
//   bun bench/quality/calibrate.ts <pairs.json>
// Labels are saved beside the pairs after every answer, so you can stop and
// come back. Redo it when the judge's model or prompt changes.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DIMENSIONS, type Dimension, type Verdict } from "./judge.ts";
import { bootstrap, type Interval } from "./stats.ts";

export type CalibrationPair = { id: string; dimension: Dimension; request: string; x: string; y: string; judge?: Verdict };
export type Labels = Record<string, Verdict>;

export const MIN_KAPPA = 0.6;

// Agreement beyond what each rater's own label rates would give by chance.
// When both used one label throughout, chance is total and they agree: 1.
export function cohensKappa(pairs: [string, string][]): number {
  const share = (count: number) => count / pairs.length;
  const observed = share(pairs.filter(([a, b]) => a === b).length);
  let chance = 0;
  for (const label of new Set(pairs.flat())) {
    chance += share(pairs.filter(([a]) => a === label).length) * share(pairs.filter(([, b]) => b === label).length);
  }
  if (chance === 1) return 1;
  return (observed - chance) / (1 - chance);
}

// Pairs both the judge and the owner labelled; 30 pairs make the interval wide.
export function calibration(pairs: CalibrationPair[], labels: Labels): { pairs: number; kappa: Interval; calibrated: boolean } {
  const both: [string, string][] = [];
  for (const pair of pairs) {
    const owner = labels[pair.id];
    if (owner && pair.judge) both.push([pair.judge, owner]);
  }
  const kappa = bootstrap(both, cohensKappa);
  return { pairs: both.length, kappa, calibrated: kappa.value >= MIN_KAPPA };
}

const ANSWERS: Record<string, string> = { a: "the first", b: "the second", tie: "neither, equally good", "?": "can't tell" };

// Blind: the judge's verdict is never shown, and which side comes first
// follows a hash of the pair's id, so neither run nor variant can be guessed.
export async function label(pairs: CalibrationPair[], labels: Labels, ask: (text: string) => Promise<string>, save: (labels: Labels) => void): Promise<Labels> {
  for (const pair of pairs) {
    if (labels[pair.id]) continue;
    const xFirst = createHash("sha256").update(pair.id).digest()[0]! % 2 === 0;
    const [first, second] = xFirst ? [pair.x, pair.y] : [pair.y, pair.x];
    const choices = Object.entries(ANSWERS).map(([key, meaning]) => `${key} (${meaning})`).join(", ");
    const text = `${DIMENSIONS[pair.dimension]}\nThe request: ${pair.request}\n\nFirst:\n${first}\n\nSecond:\n${second}\n\n${choices}? `;
    let answer = "";
    while (!(answer in ANSWERS)) answer = (await ask(text)).trim().toLowerCase();
    const verdicts: Record<string, Verdict> = { a: xFirst ? "x" : "y", b: xFirst ? "y" : "x", tie: "tie", "?": "unknown" };
    labels[pair.id] = verdicts[answer]!;
    save(labels);
  }
  return labels;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error("usage: bun bench/quality/calibrate.ts <pairs.json>");
  const labelsPath = path.replace(/\.json$/, ".labels.json");
  const pairs: CalibrationPair[] = JSON.parse(readFileSync(path, "utf8"));
  const saved: Labels = existsSync(labelsPath) ? JSON.parse(readFileSync(labelsPath, "utf8")) : {};
  const labels = await label(pairs, saved, async (text) => prompt(text) ?? "", (all) => writeFileSync(labelsPath, JSON.stringify(all, null, 2)));
  const result = calibration(pairs, labels);
  const { value, low, high } = result.kappa;
  console.log(`kappa ${value.toFixed(2)} (95% interval ${low.toFixed(2)} to ${high.toFixed(2)}) over ${result.pairs} pairs`);
  console.log(result.calibrated ? "calibrated: the judge's numbers count" : `uncalibrated (below ${MIN_KAPPA}): the judge's numbers are greyed out`);
}
