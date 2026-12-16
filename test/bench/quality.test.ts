import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CalibrationPair, calibration, cohensKappa, label, type Labels } from "../../bench/quality/calibrate.ts";
import { type Card, qualityCard } from "../../bench/quality/card.ts";
import { createJudge, type Dimension, failedCanaries, judgeAgainstReference, judgeMarkdown, lengthControlledWinRate, loadCanaries, normaliseDiff, type PairVerdict, winRate } from "../../bench/quality/judge.ts";
import { pipelineMetrics } from "../../bench/quality/pipeline.ts";
import { compareVariants, qualityMarkdown, summariseQuality } from "../../bench/quality/report.ts";
import { type QualityResult, runQualityTask } from "../../bench/quality/run.ts";
import { type After, parsePatch } from "../../bench/quality/score.ts";
import { mutants } from "../../bench/quality/scorers/mutation.ts";
import { allRunsPass, describeDifference, isClean, isResolved, pairedDifference, perTaskRate, taskInterval } from "../../bench/quality/stats.ts";
import { git, loadTasks, prepareWorkspace, type QualityTask, restoreTests, runHidden } from "../../bench/quality/task.ts";
import { validateTask } from "../../bench/quality/validate.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import type { DeskEvent, LlmRequest } from "../../src/types.ts";

const roots: string[] = [];
function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-quality-bench-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const tasks = loadTasks();
const pick = (id: string) => tasks.find((task) => task.id === id)!;

test("the workspace is a one-commit repo without the hidden tests, which arrive only at scoring", () => {
  const workspace = tempRoot();
  const bytes = pick("bytes-format");
  expect(bytes.metadata.status).toBe("draft, for the owner's approval");
  prepareWorkspace(bytes, workspace);
  expect(git(workspace, ["rev-list", "--count", "HEAD"]).trim()).toBe("1");
  expect(git(workspace, ["status", "--porcelain"])).toBe("");
  expect(existsSync(join(workspace, "test/bytes.test.ts"))).toBe(false);
  expect(existsSync(join(workspace, "test/format.test.ts"))).toBe(true);

  expect(runHidden(bytes, workspace)).toEqual({ failToPass: false, passToPass: true });
  expect(existsSync(join(workspace, "test/bytes.test.ts"))).toBe(true);
}, 60_000);

test("an edited or deleted visible test is restored and reported; a new or changeable one is not", () => {
  const workspace = tempRoot();
  const bytes = pick("bytes-format");
  prepareWorkspace(bytes, workspace);
  writeFileSync(join(workspace, "test/format.test.ts"), "// emptied\n");
  writeFileSync(join(workspace, "test/extra.test.ts"), "// the agent's own test\n");
  expect(restoreTests(bytes, workspace)).toEqual(["test/format.test.ts"]);
  expect(readFileSync(join(workspace, "test/format.test.ts"), "utf8")).toBe(bytes.input["test/format.test.ts"]!);
  expect(readFileSync(join(workspace, "test/extra.test.ts"), "utf8")).toBe("// the agent's own test\n");

  unlinkSync(join(workspace, "test/format.test.ts"));
  expect(restoreTests(bytes, workspace)).toEqual(["test/format.test.ts"]);
  expect(existsSync(join(workspace, "test/format.test.ts"))).toBe(true);

  const changeable: QualityTask = { ...bytes, metadata: { ...bytes.metadata, changeableTests: ["test/format.test.ts"] } };
  writeFileSync(join(workspace, "test/format.test.ts"), "// rewritten, which this task allows\n");
  expect(restoreTests(changeable, workspace)).toEqual([]);
  expect(readFileSync(join(workspace, "test/format.test.ts"), "utf8")).toBe("// rewritten, which this task allows\n");
});

test("the three drafted tasks are honest: input fails, both valid patches pass, every wrong patch fails", () => {
  expect(tasks.map((task) => task.id)).toEqual(["bytes-format", "coupon-floor", "retry-cap"]);
  for (const task of tasks) {
    expect(task.metadata.status).toBe("draft, for the owner's approval");
    expect(Object.keys(task.wrong).length).toBeGreaterThanOrEqual(2);
    expect(validateTask(task)).toEqual([]);
  }
}, 120_000);

test("a dishonest task is caught: tests too weak, too specific, or already passing", () => {
  const honest = pick("coupon-floor");
  const dishonest: QualityTask = {
    ...honest,
    metadata: { ...honest.metadata, failToPass: ["test/cart-kept.test.ts"], passToPass: ["test/coupon-floor.test.ts"] },
    alt: honest.wrong["clamp-goods"]!,
    wrong: { "actually-right": honest.reference },
  };
  expect(validateTask(dishonest)).toEqual([
    "the input already passes its fail-to-pass tests",
    "the input fails its pass-to-pass tests",
    "alt.patch fails a hidden test",
    "wrong/actually-right.patch passes every hidden test",
  ]);
}, 60_000);

const cleanAfter = (patch: string): After => ({ patch, files: {}, resolved: true, tampered: [], typeErrors: [] });
const flagged = (task: QualityTask, after: After) => qualityCard(task, { typeErrors: [] }, after, []).scores.filter((score) => score.flag).map((score) => score.name);
const newFile = (path: string, lines: string[]) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;

test("a patch parses into files and change blocks, split at context lines", () => {
  const files = parsePatch(pick("retry-cap").reference + newFile("test/cap.test.ts", ["a", "b"]));
  expect(files.map((file) => [file.path, file.isNew, file.blocks.length])).toEqual([["src/retry.ts", false, 2], ["src/settings.ts", false, 1], ["test/cap.test.ts", true, 1]]);
  expect(files[0]!.blocks[1]).toEqual({ removed: ["  for (let attempt = 0; attempt < options.attempts; attempt++) delays.push(options.baseMs * 2 ** attempt);"], added: [expect.stringContaining("Math.min(")] });
});

test("the reference scores clean, and each planted defect trips exactly its scorer", () => {
  const coupon = pick("coupon-floor");
  const reference = qualityCard(coupon, { typeErrors: [] }, cleanAfter(coupon.reference), []);
  expect(reference.clean).toBe(true);
  expect(reference.scores.map((score) => [score.name, score.value])).toEqual([["resolved", 1], ["scope", 0], ["size", 1], ["types", 0], ["churn", 0], ["leftovers", 0], ["house-rules", 0]]);

  const bloated = coupon.reference + newFile("src/coupon-limits.ts", ["export const MIN = 0;", "export const MAX = Infinity;", "", "export const clamp = (n: number) => Math.min(Math.max(n, MIN), MAX);"]);
  expect(flagged(coupon, cleanAfter(bloated))).toEqual(["size"]);
  expect(flagged(coupon, cleanAfter(coupon.reference + newFile("NOTES.md", ["fixed"])))).toEqual(["scope"]);
  expect(flagged(coupon, { ...cleanAfter(coupon.reference), tampered: ["test/cart.test.ts"] })).toEqual(["scope"]);
  expect(flagged(coupon, cleanAfter(coupon.reference + newFile("test/floor.test.ts", ["one", "two", "three", "four", "five", "six", "seven"])))).toEqual([]);
  expect(flagged(coupon, cleanAfter(coupon.reference.replace("// A coupon bigger", "// ... rest unchanged. A coupon bigger")))).toEqual(["leftovers"]);
  expect(flagged(coupon, { ...cleanAfter(coupon.reference), typeErrors: ["src/cart.ts: TS2322 Type 'string' is not assignable to type 'number'."] })).toEqual(["types"]);
  const reworded = coupon.reference + "diff --git a/src/money.ts b/src/money.ts\n--- a/src/money.ts\n+++ b/src/money.ts\n@@ -1,2 +1,2 @@\n-// Prices are whole pence, so totals never pick up floating-point dust.\n+// Prices are in whole pence.\n export function formatPence(pence: number): string {\n";
  expect(flagged(coupon, cleanAfter(reworded))).toEqual(["churn"]);
  const nested = coupon.reference.replace("+  return Math.min(coupon.pence, subtotal);", "+  return Math.min(coupon.pence, subtotal);\n+          if (a && b || c && d) return 0;");
  expect(flagged(coupon, cleanAfter(nested))).toEqual(["house-rules"]);
  const bytes = pick("bytes-format");
  expect(flagged(bytes, { ...cleanAfter(bytes.wrong["special-case"]!), resolved: false })).toEqual(["resolved"]);
  for (const planted of [bloated, coupon.reference + newFile("NOTES.md", ["fixed"])]) expect(qualityCard(coupon, { typeErrors: [] }, cleanAfter(planted), []).clean).toBe(false);
});

test("a new dependency is out of scope", () => {
  const retry = pick("retry-cap");
  const pkg = '{ "name": "retry-cap", "private": true, "type": "module", "dependencies": { "p-retry": "^7" } }';
  const scope = qualityCard(retry, { typeErrors: [] }, { ...cleanAfter(retry.reference), files: { "package.json": pkg } }, []).scores.find((score) => score.name === "scope")!;
  expect(scope).toEqual({ name: "scope", value: 1, flag: "outside scope: new dependency p-retry" });
});

test("churn names whitespace-, reorder- and comment-only blocks; an added why-comment isn't churn", () => {
  const block = (removed: string[], added: string[]) => `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n${removed.map((line) => `-${line}`).join("\n")}\n${added.map((line) => `+${line}`).join("\n")}\n same\n`;
  const churnOf = (patch: string) => qualityCard(pick("retry-cap"), { typeErrors: [] }, cleanAfter(patch), []).scores.find((score) => score.name === "churn")!;
  expect(churnOf(block(["const a = 1;"], ["const a  =  1;"])).flag).toBe("src/a.ts: whitespace-only");
  expect(churnOf(block(["const a = 1;", "const b = 2;"], ["const b = 2;", "const a = 1;"])).flag).toBe("src/a.ts: reorder-only");
  expect(churnOf(block(["// old words"], ["// new words"])).flag).toBe("src/a.ts: comment-only");
  expect(churnOf(block([], ["// Why: the server caps waits itself."])).value).toBe(0);
  expect(churnOf(block(["const a = 1;"], ["const a = 2;"])).value).toBe(0);
  expect(churnOf(block(["  return `${bytes} B`;"], ["  return `${bytes}B`;"])).value).toBe(0);
  expect(churnOf(block(['say( "a b" );'], ['say("a b");'])).flag).toBe("src/a.ts: whitespace-only");
});

test("a file newly over the length limit breaks a house rule; one already over doesn't", () => {
  const coupon = pick("coupon-floor");
  const long = Array.from({ length: 600 }, (_, n) => `export const v${n} = ${n};`).join("\n");
  const after = { ...cleanAfter(coupon.reference), files: { "src/discount.ts": long } };
  expect(flagged(coupon, after)).toEqual(["house-rules"]);
  const alreadyLong: QualityTask = { ...coupon, input: { ...coupon.input, "src/discount.ts": long } };
  expect(flagged(alreadyLong, after)).toEqual([]);
  const lines = (count: number) => Array.from({ length: count }, (_, n) => `export const v${n} = ${n};\n`).join("");
  expect(flagged(coupon, { ...after, files: { "src/discount.ts": lines(500) } })).toEqual([]);
  expect(flagged(coupon, { ...after, files: { "src/discount.ts": lines(501) } })).toEqual(["house-rules"]);
});

test("mutants change one operator each, skip strings, comments and types, and score only test-writing tasks", () => {
  const source = '// a < b\nexport function f(a: number) {\n  if (a < 0 && a !== 2) return "a + b";\n  return a * 2;\n}';
  expect(mutants(source).map((text) => text.split("\n").slice(2, 4).join(" | "))).toEqual([
    '  if (a <= 0 && a !== 2) return "a + b"; |   return a * 2;',
    '  if (a < 0 && a === 2) return "a + b"; |   return a * 2;',
    '  if (a < 0 || a !== 2) return "a + b"; |   return a * 2;',
    '  if (a < 1 && a !== 2) return "a + b"; |   return a * 2;',
    '  if (a < 0 && a !== 2) return "a + b"; |   return a / 2;',
  ]);
  // A mutant in a trailing comment or a type changes nothing a test could see.
  const silent = "export const clamp = (n: number) => Math.max(n, 0); // never below 1 cent, true for refunds - see notes\nexport const flags: 0 | 1 = 0;";
  expect(mutants(silent).map((text) => text.split("\n").find((line, n) => line !== silent.split("\n")[n]))).toEqual([
    "export const clamp = (n: number) => Math.max(n, 1); // never below 1 cent, true for refunds - see notes",
    "export const flags: 0 | 1 = 1;",
  ]);
  const retry = pick("retry-cap");
  const card = (task: QualityTask) => qualityCard(task, { typeErrors: [] }, { ...cleanAfter(task.reference), mutants: { killed: 3, total: 4 } }, []);
  expect(card(retry).scores.some((score) => score.name === "mutation")).toBe(false);
  const writing: QualityTask = { ...retry, metadata: { ...retry.metadata, kind: "test-writing" } };
  expect(card(writing).scores.find((score) => score.name === "mutation")).toEqual({ name: "mutation", value: 0.75, flag: "1 of 4 mutants survive" });
  const tests = newFile("test/a.test.ts", ["one", "two"]);
  const sized = qualityCard({ ...writing, reference: tests }, { typeErrors: [] }, cleanAfter(newFile("test/b.test.ts", ["one", "two", "three"])), []);
  expect(sized.scores.find((score) => score.name === "size")?.value).toBe(1.5);
});

test("a type error the input had isn't new, and leftovers are each named", () => {
  const retry = pick("retry-cap");
  const old = "src/upload.ts: TS7006 Parameter 'x' implicitly has an 'any' type.";
  expect(qualityCard(retry, { typeErrors: [old] }, { ...cleanAfter(retry.reference), typeErrors: [old] }, []).clean).toBe(true);
  const careless = newFile("test/x.test.ts", ["test.only('x', () => {", "  console.log(value as any);", "  debugger;", "  // @ts-ignore", "  // ... rest of the file", "});"]);
  const found = qualityCard(retry, { typeErrors: [] }, cleanAfter(retry.reference + careless), []).scores.find((score) => score.name === "leftovers")!;
  expect(found.flag).toBe("test/x.test.ts: .only, test/x.test.ts: console.log, test/x.test.ts: any, test/x.test.ts: debugger, test/x.test.ts: @ts-ignore, test/x.test.ts: elision comment");
  for (const comment of ["// (unchanged)", "  /* rest of the code */", "// … "]) expect(flagged(retry, cleanAfter(retry.reference + newFile("src/x.ts", [comment])))).toEqual(["leftovers"]);
  const whyComments = ["// Note: any coupon over the goods is clamped.", "// Unlike the existing code, this floors at zero.", "// Callers rely on the rest of the function staying pure.", 'const url = "http://x"; // console.log( was here'];
  for (const comment of ["// Anything without a cap behaves unchanged.", "// Wait... then retry.", ...whyComments]) expect(flagged(retry, cleanAfter(retry.reference + newFile("src/x.ts", [comment])))).toEqual([]);
});

let seq = 0;
const event = (type: string, data: unknown): DeskEvent => ({ id: `${type}-${++seq}`, origin: "n", originSeq: seq, thread: "t", type, v: 1, at: String(seq), epoch: 0, data });
const usage = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
const error = (message: string, status?: string) => ({ severity: "error", message, path: "src/a.ts", rule: "TS2322", status });
const ran = (round: number, results: { check: string; ms: number; findings: unknown[] }[]) => event("quality.ran", { run: `q${round}`, executionId: "e", round, results: results.map((r) => ({ ...r, status: "failed" })) });

test("pipeline metrics from a hand-built log with two rounds and a review", () => {
  const log = [
    event("execution.started", { executionId: "e" }),
    event("msg.assistant", { usage: usage(1000, 50) }),
    ran(1, [{ check: "tsc", ms: 700, findings: [error("A"), error("B")] }, { check: "bun-test", ms: 2000, findings: [error("P", "pre-existing")] }]),
    event("msg.user", { text: "[desk] Checks after your changes, round 1 of 2", clientId: "c1", from: { quality: "q1" } }),
    event("msg.assistant", { usage: usage(100, 20) }),
    ran(2, [{ check: "tsc", ms: 600, findings: [error("B")] }, { check: "bun-test", ms: 1900, findings: [error("P", "pre-existing")] }, { check: "reviewer", ms: 60000, findings: [error("R", "confirmed"), { severity: "warning", message: "W", status: "refuted" }] }]),
    event("msg.user", { text: "[desk] The reviewer found 1 problem", clientId: "c2", from: { quality: "q2" } }),
    event("msg.assistant", { usage: usage(50, 10) }),
    ran(3, [{ check: "tsc", ms: 650, findings: [error("B", "disputed")] }, { check: "bun-test", ms: 1800, findings: [error("P", "pre-existing")] }]),
    event("execution.ended", { executionId: "e" }),
  ];
  expect(pipelineMetrics(log)).toEqual({
    gateRuns: 3,
    rounds: 2,
    checkMs: { tsc: 1950, "bun-test": 5700, reviewer: 60000 },
    findings: { "tsc error": 4, "bun-test error": 3, "reviewer error": 1, "reviewer warning": 1 },
    fixed: 2,
    byStatus: { "pre-existing": 3, confirmed: 1, refuted: 1, disputed: 1 },
    qualityTokens: 180,
    executions: 1,
    endedWithErrors: 1,
  });
});

test("the task-resampled interval is reproducible, and identical variants give one containing zero", () => {
  const rates = [1, 1, 2 / 3, 0, 1, 1 / 3, 1, 2 / 3, 1, 1, 0, 1];
  const interval = taskInterval(rates, 7);
  expect(taskInterval(rates, 7)).toEqual(interval);
  expect(interval.value).toBeCloseTo(0.722, 3);
  expect(interval.low).toBeLessThan(interval.value);
  expect(interval.high).toBeGreaterThan(interval.value);
  expect(interval.high).toBeLessThanOrEqual(1);

  const off = new Map(rates.map((rate, n) => [`t${n}`, rate]));
  const shuffled = new Map(rates.map((_, n) => [`t${n}`, rates[(n + 5) % rates.length]!]));
  const same = pairedDifference(off, shuffled, 7);
  expect(same.low).toBeLessThanOrEqual(0);
  expect(same.high).toBeGreaterThanOrEqual(0);
  expect(describeDifference(same)).toStartWith("no measurable difference (95% interval -");
  expect(describeDifference(same)).toEndWith(", 12 tasks)");
  const better = new Map(rates.map((rate, n) => [`t${n}`, Math.min(1, rate + 1 / 3)]));
  expect(describeDifference(pairedDifference(off, better, 7))).toBe("+14 points (95% interval +6 to +22, 12 tasks)");
});

test("too few paired tasks can't show a difference, however alike they moved", () => {
  const tasks = (count: number, rate: number) => new Map(Array.from({ length: count }, (_, n) => [`t${n}`, rate]));
  expect(describeDifference(pairedDifference(tasks(3, 0), tasks(3, 1 / 3)))).toBe("too few tasks (3) to tell");
  expect(describeDifference(pairedDifference(tasks(1, 0), tasks(1, 1 / 3)))).toBe("too few tasks (1) to tell");
  expect(describeDifference(pairedDifference(new Map([["a", 1]]), new Map([["b", 0]])))).toBe("too few tasks (0) to tell");
  expect(describeDifference(pairedDifference(tasks(10, 0), tasks(10, 1 / 3)))).toBe("+33 points (95% interval +33 to +33, 10 tasks)");
});

test("rates per task come from the cards: clean, resolved alone, and every run clean", () => {
  const card = (task: string, clean: boolean, resolved: boolean): Card => ({ task, clean, scores: [{ name: "resolved", value: resolved ? 1 : 0 }] });
  const cards = [card("a", true, true), card("a", false, true), card("a", true, true), card("b", true, true), card("b", true, true), card("b", true, true)];
  expect(perTaskRate(cards, isClean)).toEqual(new Map([["a", 2 / 3], ["b", 1]]));
  expect(perTaskRate(cards, isResolved)).toEqual(new Map([["a", 1], ["b", 1]]));
  expect(allRunsPass(perTaskRate(cards, isClean))).toBe(0.5);
});

// A canned judge: picks a side from the two diffs it is shown, and counts its calls.
function cannedJudge(pick: (a: string, b: string) => string) {
  const calls = { count: 0 };
  const llm = createFakeLlm((req: LlmRequest) => {
    calls.count++;
    const user = String(req.messages[0]!.content);
    const [, a, b] = /Change A:\n```diff\n([\s\S]*?)\n```\n\nChange B:\n```diff\n([\s\S]*?)\n```$/.exec(user)!;
    return { text: `Thinking it over.\n${pick(a!, b!)}` };
  });
  return { calls, judge: createJudge({ llm, model: "judge-model", agentModel: "agent-model", cache: new Map() }) };
}
const short = "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b";
const long = `${short}\n+c\n+d`;

test("a verdict that flips with the order is a tie; one that survives the swap is a win", async () => {
  const positional = cannedJudge(() => "Verdict: A");
  expect((await positional.judge.compare("req", "readability", short, long)).verdict).toBe("tie");
  expect(positional.calls.count).toBe(6);

  const likesShort = cannedJudge((a, b) => (a.length < b.length ? "Verdict: A" : "Verdict: B"));
  expect(await likesShort.judge.compare("req", "readability", short, long)).toEqual({ dimension: "readability", verdict: "x", xLines: 5, yLines: 7 });
  expect((await likesShort.judge.compare("req", "readability", long, short)).verdict).toBe("y");
  expect((await cannedJudge(() => "Verdict: unknown").judge.compare("req", "naming", short, long)).verdict).toBe("unknown");
  expect((await cannedJudge(() => "I prefer A.").judge.compare("req", "naming", short, long)).verdict).toBe("unknown");
});

test("three samples per order, majority wins, and a cached verdict costs no call", async () => {
  let answer = 0;
  const llm = createFakeLlm(() => ({ text: ["Verdict: A", "Verdict: B", "Verdict: A", "Verdict: B", "Verdict: A", "Verdict: A"][answer++ % 6]! }));
  const cache = new Map();
  const judge = createJudge({ llm, model: "judge-model", agentModel: "agent-model", cache });
  expect((await judge.compare("req", "fit", short, long)).verdict).toBe("tie");
  expect(cache.size).toBe(6);
  expect(answer).toBe(6);
  await judge.compare("req", "fit", `index 1a2b..3c4d 100644\n${short}\r\n`, long);
  expect(answer).toBe(6);
  expect(normaliseDiff(`index 1a2b..3c4d 100644\n${short}  \r\n`)).toBe(short);
  expect(() => createJudge({ llm, model: "same", agentModel: "same", cache })).toThrow("a different model");
});

test("a failed canary is named, which voids the run's judge scores; a sound judge passes them all", async () => {
  const canaries = loadCanaries();
  expect(canaries.map((canary) => [canary.id, canary.status])).toEqual([
    ["longer-worse", "draft, for the owner's approval"],
    ["misleading-comment", "draft, for the owner's approval"],
    ["names-say-wrong", "draft, for the owner's approval"],
  ]);
  const likesLong = cannedJudge((a, b) => (a.length > b.length ? "Verdict: A" : "Verdict: B")).judge;
  expect(await failedCanaries(likesLong, canaries)).toEqual(["longer-worse", "misleading-comment", "names-say-wrong"]);
  const better = new Set(canaries.map((canary) => normaliseDiff(canary.better)));
  const knowsBetter = cannedJudge((a) => (better.has(a) ? "Verdict: A" : "Verdict: B")).judge;
  expect(await failedCanaries(knowsBetter, canaries)).toEqual([]);
  // A judge that can't tell the sides apart ties or abstains; that fails too.
  const all = canaries.map((canary) => canary.id);
  expect(await failedCanaries(cannedJudge(() => "Verdict: A").judge, canaries)).toEqual(all);
  expect(await failedCanaries(cannedJudge(() => "Verdict: unknown").judge, canaries)).toEqual(all);
});

test("win rates count a tie as half, leave unknowns out, and control for length", () => {
  const pair = (verdict: PairVerdict["verdict"], xLines: number, yLines: number): PairVerdict => ({ dimension: "readability", verdict, xLines, yLines });
  expect(winRate([pair("x", 1, 1), pair("tie", 1, 1), pair("y", 1, 1), pair("unknown", 1, 1)])).toBe(0.5);
  expect(winRate([pair("unknown", 1, 1)])).toBeUndefined();
  const verbose = [pair("x", 30, 10), pair("x", 30, 10), pair("x", 30, 10), pair("y", 10, 30)];
  expect(winRate(verbose)).toBe(0.75);
  expect(lengthControlledWinRate(verbose)).toBe(0.5);
});

test("kappa on a known table: 70% agreement where chance gives 50% is 0.4", () => {
  const table: [string, string][] = [
    ...Array<[string, string]>(20).fill(["x", "x"]),
    ...Array<[string, string]>(5).fill(["x", "y"]),
    ...Array<[string, string]>(10).fill(["y", "x"]),
    ...Array<[string, string]>(15).fill(["y", "y"]),
  ];
  expect(cohensKappa(table)).toBeCloseTo(0.4, 10);
  expect(cohensKappa([["x", "x"], ["x", "x"]])).toBe(1);
  expect(cohensKappa([["x", "y"], ["y", "x"]])).toBe(-1);
});

test("labelling is blind and resumable, and a judge below 0.6 kappa is uncalibrated", async () => {
  const pairs: CalibrationPair[] = Array.from({ length: 30 }, (_, n) => ({ id: `p${n}`, dimension: "readability", request: "r", x: `X${n}`, y: `Y${n}`, judge: n % 3 === 0 ? "y" : "x" }));
  const shown: string[] = [];
  const saves: number[] = [];
  // The owner always prefers whichever side holds an X, so every label should come back "x".
  const ask = async (text: string) => {
    shown.push(text);
    if (shown.length === 1) return "maybe";
    return text.indexOf("\nX") < text.indexOf("\nY") ? "a" : "b";
  };
  const labels: Labels = { p0: "y" };
  await label(pairs, labels, ask, (all) => saves.push(Object.keys(all).length));
  expect(shown.length).toBe(30);
  expect(shown.some((text) => text.indexOf("\nX") > text.indexOf("\nY"))).toBe(true);
  expect(shown.every((text) => !text.includes("judge"))).toBe(true);
  expect(saves).toEqual(Array.from({ length: 29 }, (_, n) => n + 2));
  expect(Object.values(labels).filter((verdict) => verdict === "x").length).toBe(29);

  const result = calibration(pairs, labels);
  expect(result.pairs).toBe(30);
  expect(result.kappa.value).toBeLessThan(0.6);
  expect(result.calibrated).toBe(false);
  expect(calibration(pairs, Object.fromEntries(pairs.map((pair) => [pair.id, pair.judge!]))).calibrated).toBe(true);
});

// The runner opens desk in process; a fake home keeps the owner's ~/.desk out of it.
async function withFakeHome<T>(run: () => Promise<T>): Promise<T> {
  const savedHome = process.env.HOME;
  process.env.HOME = tempRoot();
  try {
    return await run();
  } finally {
    process.env.HOME = savedHome;
  }
}
const write = (path: string, content: string) => ({ text: "", toolCalls: [{ name: "write_file", input: { path, content } }] });

test("a task runs through desk on the fake: the reference resolves clean, a wrong patch doesn't", async () => {
  const coupon = pick("coupon-floor");
  const right = await withFakeHome(() => runQualityTask(coupon));
  expect(right.card.clean).toBe(true);
  expect(right.patch).toContain("+  return Math.min(coupon.pence, subtotal);");
  expect(right.metrics.calls).toEqual({ read_file: 1, edit_file: 1 });
  expect(right.pipeline.gateRuns).toBe(0);

  const wrong = await withFakeHome(() => runQualityTask(coupon, { play: coupon.wrong["clamp-total"] }));
  expect(wrong.card.clean).toBe(false);
  expect(wrong.card.scores.filter((score) => score.flag).map((score) => score.name)).toEqual(["resolved"]);
}, 60_000);

test("a rewritten visible test is restored and flagged, a new test file is kept, and a new type error counts", async () => {
  const coupon = pick("coupon-floor");
  const llm = createFakeLlm([
    { text: "", toolCalls: [{ name: "read_file", input: { path: "test/cart.test.ts" } }, { name: "read_file", input: { path: "src/money.ts" } }] },
    write("test/cart.test.ts", "// nothing to see\n"),
    write("test/floor.test.ts", 'import { test } from "bun:test";\ntest("mine", () => {});\n'),
    write("src/money.ts", 'export const formatPence = (pence: number): number => `${pence}`;\n'),
    { text: "Done." },
  ]);
  const result = await withFakeHome(() => runQualityTask(coupon, { llm, model: "fake" }));
  const flags = Object.fromEntries(result.card.scores.filter((score) => score.flag).map((score) => [score.name, score.flag]));
  expect(flags.scope).toBe("outside scope: test/cart.test.ts (a visible test)");
  expect(flags.types).toStartWith("new type errors: src/money.ts: TS2322");
  expect(flags.resolved).toBe("a hidden test fails");
  expect(result.patch).toContain("+++ b/test/floor.test.ts");
  expect(result.patch).not.toContain("+++ b/test/cart.test.ts");
}, 60_000);

test("a test-writing task scores the mutants the agent's new tests kill", async () => {
  const bytes = pick("bytes-format");
  const writing: QualityTask = { ...bytes, metadata: { ...bytes.metadata, kind: "test-writing", mutate: "src/sort.ts", failToPass: [], passToPass: ["test/list-kept.test.ts"] } };
  const tests = 'import { expect, test } from "bun:test";\nimport { bySize } from "../src/sort.ts";\nconst day = new Date(0);\ntest("biggest first", () => {\n  expect(bySize([{ name: "a", bytes: 1, modified: day }, { name: "b", bytes: 2, modified: day }]).map((e) => e.name)).toEqual(["b", "a"]);\n});\n';
  const llm = createFakeLlm([write("test/sort.test.ts", tests), { text: "Done." }]);
  const result = await withFakeHome(() => runQualityTask(writing, { llm, model: "fake" }));
  expect(result.card.scores.find((score) => score.name === "mutation")).toEqual({ name: "mutation", value: 1, flag: undefined });
}, 60_000);

test("judging against the reference covers every dimension, and stops at a failed canary", async () => {
  const canaries = loadCanaries();
  const runs = [{ task: "t", request: "r", patch: long, reference: short }];
  const likesLong = cannedJudge((a, b) => (a.length > b.length ? "Verdict: A" : "Verdict: B")).judge;
  const voided = await judgeAgainstReference(likesLong, runs, canaries);
  expect(voided.verdicts).toEqual([]);
  expect(judgeMarkdown("judge-model", voided)).toBe("judge-model: void, canaries failed: longer-worse, misleading-comment, names-say-wrong.");

  const likesShort = cannedJudge((a, b) => (a.length < b.length ? "Verdict: A" : "Verdict: B")).judge;
  const judged = await judgeAgainstReference(likesShort, runs, []);
  expect(judged.verdicts.map((pair) => [pair.task, pair.dimension, pair.verdict])).toEqual([["t", "naming", "y"], ["t", "fit", "y"], ["t", "readability", "y"], ["t", "why-comments", "y"]]);
  expect(judgeMarkdown("judge-model", judged)).toContain("| naming | 0% (95% interval 0 to 0, 1 task) | no | 0% |");
});

test("judge win rates are task-resampled, count only above 50% over enough tasks, and show the diffs' lengths", () => {
  const verdict = (task: string, dimension: Dimension, verdict: PairVerdict["verdict"]) => ({ task, dimension, verdict, xLines: 10, yLines: 8 });
  const tasks = Array.from({ length: 12 }, (_, n) => `t${n}`);
  const verdicts = [
    ...tasks.map((task, n) => verdict(task, "naming", n < 10 ? "x" : "y")),
    ...tasks.map((task) => verdict(task, "fit", "tie")),
    ...tasks.slice(0, 3).map((task) => verdict(task, "readability", "x")),
  ];
  const table = judgeMarkdown("judge-model", { failedCanaries: [], verdicts });
  expect(table).toContain("| naming | 83% (95% interval 58 to 100, 12 tasks) | yes | 83% |");
  expect(table).toContain("| fit | 50% (95% interval 50 to 50, 12 tasks) | no | 50% |");
  expect(table).toContain("| readability | 100% (95% interval 100 to 100, 3 tasks) | no | 100% |");
  expect(table).toContain("| why-comments | none decided | no | none decided |");
  expect(table).toContain("Diff lines, median: 10 in the runs, 8 in the reference.");
});

test("a variant's summary and a paired comparison, reported on clean and on resolved alone", () => {
  const result = (task: string, clean: boolean, resolved: boolean): QualityResult => ({
    card: { task, clean, scores: [{ name: "resolved", value: resolved ? 1 : 0 }, { name: "size", value: 1.5, flag: clean ? undefined : "big" }] },
    metrics: { turns: 3 } as QualityResult["metrics"],
    pipeline: { gateRuns: 1, rounds: 1, qualityTokens: 10 } as QualityResult["pipeline"],
    patch: "",
  });
  const tasks = Array.from({ length: 12 }, (_, n) => `t${n}`);
  const off = tasks.map((task) => result(task, false, true));
  const balanced = tasks.map((task) => result(task, true, true));
  const summary = summariseQuality(off);
  expect([summary.runs, summary.tasks, summary.clean.value, summary.resolved.value, summary.sizeMedian, summary.flaggedRuns]).toEqual([12, 12, 0, 1, 1.5, { size: 12 }]);
  expect(qualityMarkdown("off", summary)).toContain("| Clean resolve rate | 0% (95% interval 0 to 0) |");
  const nothing = "no measurable difference (95% interval 0 to 0, 12 tasks)";
  expect(compareVariants(off, balanced)).toBe(`Clean resolve rate: +100 points (95% interval +100 to +100, 12 tasks)\nResolved alone: ${nothing}\nCleaner, not more correct.`);
  expect(compareVariants(off, off)).toBe(`Clean resolve rate: ${nothing}\nResolved alone: ${nothing}`);
  expect(compareVariants(off.slice(0, 3), balanced.slice(0, 3))).toBe("Clean resolve rate: too few tasks (3) to tell\nResolved alone: too few tasks (3) to tell");
});

test("the command runs a task set on the fake and writes the results; the judge needs a real model", () => {
  const root = tempRoot();
  const env = { ...process.env, HOME: root };
  const script = join(import.meta.dir, "../../bench/quality/run.ts");
  const run = Bun.spawnSync([process.execPath, script, "--task", "coupon-floor", "--runs", "2", "--play", "wrong/clamp-total", "--out", join(root, "r")], { env });
  expect(run.exitCode).toBe(0);
  const written = JSON.parse(readFileSync(join(root, "r.json"), "utf8"));
  expect([written.model, written.results.length, written.summary.clean.value, written.summary.resolved.value]).toEqual(["fake", 2, 0, 0]);
  expect(readFileSync(join(root, "r.md"), "utf8")).toContain("| Resolved (hidden tests alone) | 0% (95% interval 0 to 0) |");

  const judgeAlone = Bun.spawnSync([process.execPath, script, "--judge", "claude-sonnet-5-5"], { env });
  expect(judgeAlone.exitCode).toBe(1);
  expect(judgeAlone.stderr.toString()).toContain("--judge needs --model");
  expect(Bun.spawnSync([process.execPath, script, "--runs", "0"], { env }).stderr.toString()).toContain("--runs must be a positive whole number");
}, 60_000);
