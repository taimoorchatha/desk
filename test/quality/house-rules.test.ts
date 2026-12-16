// The planted leftovers mirror DA's planted-defect diffs (test/bench/quality.test.ts).
import { expect, test } from "bun:test";
import type { CheckInput, DiffLine, QualityCheck } from "../../src/quality/check.ts";
import { qualityChecks } from "../../src/quality/checks.ts";
import type { HouseRuleLimits } from "../../src/quality/config.ts";
import { houseRules } from "../../src/quality/house-rules.ts";

type Diff = { added?: DiffLine[]; removed?: DiffLine[]; houseRules?: HouseRuleLimits; testsFailing?: boolean; files?: Record<string, string> };

async function check(diff: Diff) {
  const added = diff.added ?? [];
  const removed = diff.removed ?? [];
  const changed = [...new Set([...added, ...removed].map((line) => line.path))];
  const config = { levels: {}, checks: {}, reviewers: [], houseRules: diff.houseRules ?? {}, problems: [] };
  const input: CheckInput = { workspace: "/w", base: "b0", changed, scope: "changed", applies: { found: "built in" }, added, removed, testsFailing: diff.testsFailing, config };
  const files = diff.files ?? {};
  const read = async (path: string) => (path in files ? files[path]! : Promise.reject(new Error(`${path} is protected`)));
  const ctx = { spawn: async () => ({ stdout: "", stderr: "", code: 0 }), read, signal: new AbortController().signal, deadline: 0, tmp: "/t" };
  return houseRules.run(input, ctx);
}
const at = (path: string, texts: string[], from = 1): DiffLine[] => texts.map((text, i) => ({ path, line: from + i, text }));
const said = (findings: { severity: string; message: string; line?: number }[]) => findings.map(({ severity, message, line }) => [severity, message, line]);

test("house rules is the one code check in the list", () => {
  expect(qualityChecks.map((qualityCheck: QualityCheck) => qualityCheck.id)).toEqual(["house-rules"]);
});

test("planted leftovers are errors or warnings by rule, and why-comments pass", async () => {
  const planted = ['test.only("a", () => {});', "  debugger;", "  // ... existing code", 'test.skip("b", () => {});', 'xit("c", () => {});', "console.log(total);", "// @ts-ignore", "const a: any = 1;"];
  const fine = ["// Note: any coupon over the goods is clamped.", "// Unlike the existing code, this floors at zero.", 'const url = "http://x"; // console.log( was here'];
  const outcome = await check({ added: at("test/x.test.ts", [...planted, ...fine]) });
  expect(outcome.status).toBe("failed");
  expect(said(outcome.findings)).toEqual([
    ["error", "added .only", 1],
    ["error", "added a skipped or todo test", 4],
    ["error", "added a skipped or todo test", 5],
    ["error", "added debugger", 2],
    ["error", "an elision comment stands in for code", 3],
    ["warning", "added console.log", 6],
    ["warning", "added @ts-ignore or @ts-expect-error", 7],
    ["warning", "added any", 8],
  ]);
  // .skip outside a test file and any outside TypeScript are someone else's API.
  const elsewhere = await check({ added: at("src/lib.py", ["queue.skip(1)", "x: any = 1"]) });
  expect(elsewhere).toEqual({ status: "passed", summary: "no problems", findings: [] });
});

test("the error rules pass correct code and catch chained and commented leftovers", async () => {
  const fine = [
    ...at("src/a.ts", ["// ...rest holds the props we pass through", "  debugger: false,"]),
    ...at(".github/ci.yml", ["# ... and the rest of the file is generated"]),
    ...at("README.md", ["debugger statements are flagged"]),
    ...at("tests/test_models.py", ["User.objects.only('name')"]),
  ];
  expect(await check({ added: fine })).toEqual({ status: "passed", summary: "no problems", findings: [] });
  const leftovers = ['test.only.each([1, 2])("a", () => {});', 'describe.skip.each([1])("b", () => {});', '/* focus */ it.only("c", () => {});', "  // ... rest of the function"];
  expect(said((await check({ added: at("test/x.test.ts", leftovers) })).findings)).toEqual([
    ["error", "added .only", 1],
    ["error", "added .only", 3],
    ["error", "added a skipped or todo test", 2],
    ["error", "an elision comment stands in for code", 4],
  ]);
});

test("one long minified line, or a long run of spaces, is read in linear time", async () => {
  const line = JSON.stringify(Array.from({ length: 20_000 }, (_, i) => `https://example.com/${i}`));
  const spaces = " ".repeat(100_000);
  const lines = [line, `debugger${spaces}x`, `// ...${spaces}x`];
  const started = performance.now();
  await check({ added: at("src/data.ts", lines), removed: at("src/data.ts", lines) });
  expect(performance.now() - started).toBeLessThan(2000);
});

test("a package.json that isn't an object, or a file the read refuses, loses no other finding", async () => {
  const added = [...at("package.json", ['  "x": 1']), ...at(".env", ["A=1"]), ...at("test/a.test.ts", ['it.only("a", () => {});'])];
  const outcome = await check({ added, files: { "package.json": "null", "test/a.test.ts": "" }, houseRules: { maxFileLines: 500 } });
  expect(said(outcome.findings)).toEqual([["error", "added .only", 1]]);
});

test("a console.log already present isn't flagged, even on an edited line", async () => {
  const removed = at("src/a.ts", ["console.log(total);"], 7);
  const added = at("src/a.ts", ["console.log(total, tax);"], 7);
  expect((await check({ removed, added })).findings).toEqual([]);
  const another = at("src/a.ts", ["console.log(total, tax);", "console.log(more);"], 7);
  expect(said((await check({ removed, added: another })).findings)).toEqual([["warning", "added console.log", 8]]);
});

test("a long file is flagged only with maxFileLines, and only when the change pushed it over", async () => {
  const files = { "src/big.ts": "x\n".repeat(600) };
  const pushed = at("src/big.ts", Array(160).fill("y"), 441);
  const grew = at("src/big.ts", Array(50).fill("y"), 551);
  expect((await check({ added: pushed, files })).findings).toEqual([]);
  const over = await check({ added: pushed, files, houseRules: { maxFileLines: 500 } });
  expect(over.status).toBe("failed");
  expect(over.findings).toEqual([{ severity: "error", path: "src/big.ts", message: "the change took the file over 500 lines (now 600)" }]);
  expect((await check({ added: grew, files, houseRules: { maxFileLines: 500 } })).findings).toEqual([]);
});

test("an edited assertion while tests fail, and fewer test cases, are warnings", async () => {
  const removed = at("test/a.test.ts", ["  expect(sum(1, 1)).toBe(3);"], 4);
  const added = at("test/a.test.ts", ["  expect(sum(1, 1)).toBe(2);"], 4);
  const outcome = await check({ removed, added, testsFailing: true });
  expect(outcome.status).toBe("passed");
  expect(said(outcome.findings)).toEqual([["warning", "test file edited while its tests were failing: check it was the test that was wrong", undefined]]);
  expect((await check({ removed, added })).findings).toEqual([]);
  const dropped = await check({ removed: at("test/a.test.ts", ['test("adds", () => {', "});", 'it("subtracts", () => {});']) });
  expect(said(dropped.findings)).toEqual([["warning", "2 fewer test cases than at the base: check it was the test that was wrong", undefined]]);
});

test("a new dependency is a warning; a version bump or a new script is not", async () => {
  const files = { "package.json": JSON.stringify({ scripts: { lint: "x" }, dependencies: { zod: "4.6.8", "left-pad": "^1.0.0" } }) };
  const removed = at("package.json", ['    "zod": "4.6.7",'], 9);
  const added = at("package.json", ['    "lint": "x",', '    "zod": "4.6.8",', '    "left-pad": "^1.0.0"'], 5);
  const outcome = await check({ removed, added, files });
  expect(said(outcome.findings)).toEqual([["warning", "new dependency left-pad", 7]]);
});

test("a diff over maxDiff or maxFiles is info, counted apart for code and tests", async () => {
  const added = [...at("src/a.ts", Array(4).fill("x")), ...at("test/a.test.ts", Array(2).fill("y")), ...at("README.md", Array(9).fill("z"))];
  const houseRules = { maxDiff: { code: 3, tests: 2 }, maxFiles: 2 };
  expect(said((await check({ added, houseRules })).findings)).toEqual([
    ["info", "4 lines of code changed, over 3", undefined],
    ["info", "3 files changed, over 2", undefined],
  ]);
});
