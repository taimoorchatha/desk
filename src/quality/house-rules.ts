// desk's house rules: what an unfinished or careless change leaves behind,
// read from the diff. Each rule looks only at added lines, or at what the
// change made worse, so old code never trips it. The size limits are off
// unless quality.json sets them. See docs/spec/quality.md, "House rules (DF)".
import type { CheckCtx, CheckInput, DiffLine, Finding, QualityCheck, Severity } from "./check.ts";
import { summarize } from "./parsers.ts";

const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(go|py)$/;
const JS_OR_TS = /\.[cm]?[jt]sx?$/;
const TYPESCRIPT = /\.[cm]?tsx?$/;
const CODE_FILE = /\.([cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|c|cpp|h|hpp)$/;
const TEST_CASE = /\b(test|it)(\.\w+)*\(/g;
const JSON_KEY = /^\s*"([^"]+)"\s*:/;

// An elision comment stands in for code: it is a bare ellipsis, or opens with
// "existing code" or "rest of the file". A why-comment that merely mentions
// the existing code, or a ...rest spread, is fine.
const ELIDED_CODE = /(\/\/|\/\*|#)\s*((\.\.\.|…)\s*)?(existing code|rest of (the )?(file|code|function)\b)/i;
const BARE_ELLIPSIS = /(\/\/|\/\*|#)\s*(\.\.\.|…)\s*(\*\/\s*)?$/;

type LineRule = { severity: Severity; message: string; pattern: RegExp; onCode: boolean; files?: RegExp };
const LINE_RULES: LineRule[] = [
  { severity: "error", message: "added .only", pattern: /\b(describe|it|test|suite|bench)(\.\w+)*\.only\b/, onCode: true, files: TEST_FILE },
  { severity: "error", message: "added a skipped or todo test", pattern: /\b(describe|it|test|suite|bench)(\.\w+)*\.(skip|todo)\b|\bx(it|test|describe)\(/, onCode: true, files: TEST_FILE },
  { severity: "error", message: "added debugger", pattern: /^\s*debugger\s*(;\s*)?$/, onCode: true, files: JS_OR_TS },
  { severity: "error", message: "an elision comment stands in for code", pattern: ELIDED_CODE, onCode: false },
  { severity: "error", message: "an elision comment stands in for code", pattern: BARE_ELLIPSIS, onCode: false },
  { severity: "warning", message: "added console.log", pattern: /\bconsole\.log\(/, onCode: true },
  { severity: "warning", message: "added @ts-ignore or @ts-expect-error", pattern: /@ts-(ignore|expect-error)/, onCode: false },
  { severity: "warning", message: "added any", pattern: /:\s*any\b|\bas any\b|<any>/, onCode: true, files: TYPESCRIPT },
];

// The line with its // and /* */ comments taken out, outside strings. One
// pass, because a minified line in the diff can be a megabyte long.
function codeOf(line: string): string {
  let code = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote) {
      const isEscape = char === "\\";
      code += isEscape ? line.slice(i, i + 2) : char;
      if (isEscape) i++;
      else if (char === quote) quote = "";
      continue;
    }
    if (line.startsWith("//", i)) break;
    if (line.startsWith("/*", i)) {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) break;
      code += " ";
      i = end + 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    code += char;
  }
  return code;
}

type RuleLine = DiffLine & { code: string };

function matches(rule: LineRule, line: RuleLine): boolean {
  const isWrongFile = rule.files !== undefined && !rule.files.test(line.path);
  if (isWrongFile) return false;
  return rule.pattern.test(rule.onCode ? line.code : line.text);
}

// A match on a removed line excuses one on an added line in the same file,
// so an edited line that already had a console.log isn't flagged.
function lineFindings(input: CheckInput): Finding[] {
  const findings: Finding[] = [];
  const added = input.added.map((line) => ({ ...line, code: codeOf(line.text) }));
  const removed = input.removed.map((line) => ({ ...line, code: codeOf(line.text) }));
  for (const rule of LINE_RULES) {
    const excused = new Map<string, number>();
    for (const line of removed.filter((line) => matches(rule, line))) excused.set(line.path, (excused.get(line.path) ?? 0) + 1);
    for (const line of added.filter((line) => matches(rule, line))) {
      const left = excused.get(line.path) ?? 0;
      if (left > 0) excused.set(line.path, left - 1);
      else findings.push({ severity: rule.severity, message: rule.message, path: line.path, line: line.line });
    }
  }
  return findings;
}

function testCases(lines: DiffLine[], path: string): number {
  const inFile = lines.filter((line) => line.path === path);
  return inFile.reduce((sum, line) => sum + (codeOf(line.text).match(TEST_CASE)?.length ?? 0), 0);
}

function testFindings(input: CheckInput): Finding[] {
  const touched = [...new Set([...input.added, ...input.removed].map((line) => line.path))];
  const findings: Finding[] = [];
  for (const path of touched.filter((touchedPath) => TEST_FILE.test(touchedPath))) {
    const fewer = testCases(input.removed, path) - testCases(input.added, path);
    if (fewer > 0) findings.push({ severity: "warning", path, message: `${fewer} fewer test cases than at the base: check it was the test that was wrong` });
    if (input.testsFailing) findings.push({ severity: "warning", path, message: "test file edited while its tests were failing: check it was the test that was wrong" });
  }
  return findings;
}

function lineCount(text: string): number {
  return text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
}

async function fileLengthFindings(input: CheckInput, ctx: CheckCtx): Promise<Finding[]> {
  const max = input.config.houseRules.maxFileLines;
  if (max === undefined) return [];
  const findings: Finding[] = [];
  for (const path of new Set(input.added.map((line) => line.path))) {
    let text: string;
    try {
      text = await ctx.read(path);
    } catch {
      continue; // a file the read refuses (.env) is no reason to lose the other findings
    }
    const now = lineCount(text);
    const addedHere = input.added.filter((line) => line.path === path).length;
    const removedHere = input.removed.filter((line) => line.path === path).length;
    const before = now - addedHere + removedHere;
    if (now > max && before <= max) findings.push({ severity: "error", path, message: `the change took the file over ${max} lines (now ${now})` });
  }
  return findings;
}

// A dependency is new when its key line was added, not edited, and it is
// listed in the package.json as it is now.
async function dependencyFindings(input: CheckInput, ctx: CheckCtx): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const path of input.changed.filter((changed) => changed === "package.json" || changed.endsWith("/package.json"))) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(await ctx.read(path));
    } catch {
      continue; // a broken package.json is the typecheck's and the tests' to report
    }
    const isObject = typeof manifest === "object" && manifest !== null && !Array.isArray(manifest);
    if (!isObject) continue;
    const listed = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((field) => Object.keys((manifest as Record<string, object | null>)[field] ?? {}));
    const edited = new Set(input.removed.filter((line) => line.path === path).map((line) => JSON_KEY.exec(line.text)?.[1]));
    for (const line of input.added.filter((added) => added.path === path)) {
      const name = JSON_KEY.exec(line.text)?.[1];
      const isNew = name !== undefined && listed.includes(name) && !edited.has(name);
      if (isNew) findings.push({ severity: "warning", path, line: line.line, message: `new dependency ${name}` });
    }
  }
  return findings;
}

function sizeFindings(input: CheckInput): Finding[] {
  const { maxDiff, maxFiles } = input.config.houseRules;
  const findings: Finding[] = [];
  const codeLines = [...input.added, ...input.removed].filter((line) => CODE_FILE.test(line.path));
  const testLines = codeLines.filter((line) => TEST_FILE.test(line.path)).length;
  const sourceLines = codeLines.length - testLines;
  if (maxDiff && sourceLines > maxDiff.code) findings.push({ severity: "info", message: `${sourceLines} lines of code changed, over ${maxDiff.code}` });
  if (maxDiff && testLines > maxDiff.tests) findings.push({ severity: "info", message: `${testLines} lines of tests changed, over ${maxDiff.tests}` });
  if (maxFiles && input.changed.length > maxFiles) findings.push({ severity: "info", message: `${input.changed.length} files changed, over ${maxFiles}` });
  return findings;
}

export const houseRules: QualityCheck = {
  id: "house-rules",
  title: "House rules",
  tags: ["@rules"],
  applies: async () => ({ found: "built in" }),
  async run(input, ctx) {
    const findings = [...lineFindings(input), ...testFindings(input), ...(await fileLengthFindings(input, ctx)), ...(await dependencyFindings(input, ctx)), ...sizeFindings(input)];
    const hasErrors = findings.some((finding) => finding.severity === "error");
    return { status: hasErrors ? "failed" : "passed", summary: summarize(findings), findings };
  },
};
