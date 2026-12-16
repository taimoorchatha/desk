// Each parser on output captured from the real tool (tsc 7, bun test 1.4.5,
// biome 1.9.4 and 2.6.11) or written from the tool's documented format.
import { expect, test } from "bun:test";
import { type ParserInput, parseOutput } from "../../src/quality/parsers.ts";

const workspace = "/work/app";
const run = (fields: Partial<ParserInput>): ParserInput => ({ check: "c", stdout: "", stderr: "", code: 1, workspace, severity: "error", ...fields });

test("exit-code passes on 0 and is one finding with the tail otherwise", () => {
  expect(parseOutput("exit-code", run({ code: 0 }))).toEqual({ status: "passed", summary: "no problems", findings: [] });
  const failed = parseOutput("exit-code", run({ check: "prettier", code: 2, stderr: "a.ts: not formatted" }));
  expect(failed.status).toBe("failed");
  expect(failed.findings).toEqual([{ severity: "error", message: "prettier exited with code 2", detail: "a.ts: not formatted" }]);
  expect(failed.tail).toBe("a.ts: not formatted");
});

test("output a parser can't read is status error, one warning and the last 30 lines", () => {
  const printed = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  for (const parser of ["tsc", "eslint-json", "biome-json", "junit", "sarif", "lines"] as const) {
    const outcome = parseOutput(parser, run({ check: "x", stdout: printed }));
    expect(outcome.status).toBe("error");
    expect(outcome.findings).toEqual([{ severity: "warning", message: "could not read x's output" }]);
    expect(outcome.tail!.split("\n")).toEqual(Array.from({ length: 30 }, (_, i) => `line ${i + 10}`));
  }
});

test("tsc: placed errors, global errors, and indented lines as the detail", () => {
  const stdout = [
    "src/a.ts(2,29): error TS2322: Type 'string' is not assignable to type 'number'.",
    "/work/app/src/b.ts(4,3): error TS2345: Argument of type '(a: { n: string; }) => void' is not assignable.",
    "  Types of parameters 'a' and 'a' are incompatible.",
    "    Type 'number' is not assignable to type 'string'.",
    "error TS5058: The specified path does not exist: 'nope'.",
  ].join("\n");
  const outcome = parseOutput("tsc", run({ stdout }));
  expect(outcome.status).toBe("failed");
  expect(outcome.summary).toBe("3 errors in 2 files");
  expect(outcome.findings).toEqual([
    { severity: "error", message: "Type 'string' is not assignable to type 'number'.", path: "src/a.ts", line: 2, column: 29, rule: "TS2322" },
    {
      severity: "error",
      message: "Argument of type '(a: { n: string; }) => void' is not assignable.",
      path: "src/b.ts",
      line: 4,
      column: 3,
      rule: "TS2345",
      detail: "Types of parameters 'a' and 'a' are incompatible.\nType 'number' is not assignable to type 'string'.",
    },
    { severity: "error", message: "The specified path does not exist: 'nope'.", rule: "TS5058" },
  ]);
  expect(parseOutput("tsc", run({ code: 0 })).status).toBe("passed");
});

test("lines: an owner's script, cargo's short format, go vet and pyright", () => {
  const stdout = "scripts/x.sh:3: no TODO in shipped code\nsrc/main.rs:2:5: error[E0425]: cannot find value `y`\n/elsewhere/z.rs:1:1: warning: unused\n";
  const stderr = "./main.go:5:2: fmt.Printf format %d has arg of wrong type\n  /work/app/m.py:10:5 - error: \"x\" is not defined\nsummary: 4 problems\n";
  const outcome = parseOutput("lines", run({ stdout, stderr }));
  expect(outcome.findings).toEqual([
    { severity: "error", message: "no TODO in shipped code", path: "scripts/x.sh", line: 3 },
    { severity: "error", message: "cannot find value `y`", path: "src/main.rs", line: 2, column: 5, rule: "E0425" },
    { severity: "warning", message: "unused", path: "/elsewhere/z.rs", line: 1, column: 1 },
    { severity: "error", message: "fmt.Printf format %d has arg of wrong type", path: "main.go", line: 5, column: 2 },
    { severity: "error", message: '"x" is not defined', path: "m.py", line: 10, column: 5 },
  ]);
  const warningsOnly = parseOutput("lines", run({ stdout: "a.sh:1: odd", severity: "warning", code: 0 }));
  expect(warningsOnly.status).toBe("passed");
});

test("eslint-json: severity 2 is an error, 1 a warning, paths made relative", () => {
  const stdout = JSON.stringify([
    { filePath: "/work/app/src/a.ts", messages: [{ ruleId: "no-unused-vars", severity: 2, message: "'x' is unused.", line: 1, column: 7 }] },
    { filePath: "/work/app/src/b.ts", messages: [{ ruleId: null, severity: 1, message: "File ignored", line: 0, column: 0 }] },
    { filePath: "/work/app/src/c.ts", messages: [] },
  ]);
  const outcome = parseOutput("eslint-json", run({ stdout }));
  expect(outcome.status).toBe("failed");
  expect(outcome.findings).toEqual([
    { severity: "error", message: "'x' is unused.", path: "src/a.ts", line: 1, column: 7, rule: "no-unused-vars" },
    { severity: "warning", message: "File ignored", path: "src/b.ts", line: 0, column: 0 },
  ]);
});

// Captured from `biome lint --reporter=json` (biome 2.6.11), stdout whole.
const BIOME_2 = `{"summary":{"changed":0,"unchanged":2,"matches":0,"duration":4449318,"errors":3,"warnings":1,"infos":0,"skipped":0,"suggestedFixesSkipped":0,"diagnosticsNotPrinted":0,"scannerDuration":1369844},"diagnostics":[{"severity":"warning","message":"This variable unused is unused.","category":"lint/correctness/noUnusedVariables","location":{"path":"src/a.js","start":{"line":1,"column":7},"end":{"line":1,"column":13}},"advices":[]},{"severity":"error","message":"This is an unexpected use of the debugger statement.","category":"lint/suspicious/noDebugger","location":{"path":"src/a.js","start":{"line":3,"column":3},"end":{"line":3,"column":12}},"advices":[]},{"severity":"error","message":"This is an unexpected use of the debugger statement.","category":"lint/suspicious/noDebugger","location":{"path":"src/uni.js","start":{"line":4,"column":3},"end":{"line":4,"column":12}},"advices":[]},{"severity":"error","message":"Using == may be unsafe if you are relying on type coercion.","category":"lint/suspicious/noDoubleEquals","location":{"path":"src/uni.js","start":{"line":5,"column":12},"end":{"line":5,"column":14}},"advices":[]}],"command":"lint"}`;

test("biome-json: biome 2 gives the line and column", () => {
  const outcome = parseOutput("biome-json", run({ stdout: BIOME_2 }));
  expect(outcome.status).toBe("failed");
  expect(outcome.summary).toBe("3 errors and 1 other finding in 2 files");
  expect(outcome.findings[0]).toEqual({ severity: "warning", message: "This variable unused is unused.", rule: "lint/correctness/noUnusedVariables", path: "src/a.js", line: 1, column: 7 });
  expect(outcome.findings.map(({ path, line, column }) => [path, line, column])).toEqual([
    ["src/a.js", 1, 7],
    ["src/a.js", 3, 3],
    ["src/uni.js", 4, 3],
    ["src/uni.js", 5, 12],
  ]);
});

// Captured from biome 1.9.4 on the same src/uni.js; each diagnostic's
// message markup and advices are left out.
const UNI_JS = "// h\u00e9llo w\u00f6rld \u2014 \u00fcn\u00efcode \u2713\u2713\u2713\u2713\u2713\u2713\u2713\u2713\u2713\u2713 \u65e5\u672c\u8a9e\u65e5\u672c\u8a9e\u65e5\u672c\u8a9e\u65e5\u672c\u8a9e\nexport const a = 1;\nexport function g(x) {\n  debugger;\n  return x == 1;\n}\n";
const biome1 = (category: string, description: string, span: [number, number]) => ({ category, severity: "error", description, location: { path: { file: "./src/uni.js" }, span, sourceCode: UNI_JS } });

test("biome-json: biome 1's byte span into the quoted source gives the line and column", () => {
  const diagnostics = [
    biome1("lint/suspicious/noDebugger", "This is an unexpected use of the debugger statement.", [144, 153]),
    biome1("lint/suspicious/noDoubleEquals", "Use === instead of ==. == is only allowed when comparing against `null`", [165, 167]),
  ];
  const stdout = JSON.stringify({ summary: { errors: 2 }, diagnostics });
  const outcome = parseOutput("biome-json", run({ stdout }));
  expect(outcome.findings.map(({ message, path, line, column }) => [message.slice(0, 11), path, line, column])).toEqual([
    ["This is an ", "src/uni.js", 4, 3],
    ["Use === ins", "src/uni.js", 5, 12],
  ]);
});

test("warnings a tool exits non-zero on are kept, and the check passes", () => {
  const report = JSON.stringify({ runs: [{ results: [{ ruleId: "B101", level: "warning", message: { text: "assert used" } }] }] });
  expect(parseOutput("sarif", run({ report, code: 1 }))).toEqual({ status: "passed", summary: "0 errors and 1 other finding in 0 files", findings: [{ severity: "warning", message: "assert used", rule: "B101" }] });
  const lint = JSON.stringify([{ filePath: "/work/app/a.js", messages: [{ ruleId: "no-console", severity: 1, message: "Unexpected console." }] }]);
  expect(parseOutput("eslint-json", run({ stdout: lint, code: 1 })).status).toBe("passed");
});

test("a level named like an Object member is no level at all", () => {
  const result = (level: string) => ({ ruleId: "R", level, message: { text: "m" } });
  const report = JSON.stringify({ runs: [{ results: [result("constructor"), result("__proto__")] }] });
  expect(parseOutput("sarif", run({ report, code: 0 })).findings.map((finding) => finding.severity)).toEqual(["warning", "warning"]);
  const biome = JSON.stringify({ diagnostics: [{ severity: "toString", message: "m" }] });
  expect(parseOutput("biome-json", run({ stdout: biome, code: 0 })).findings).toEqual([{ severity: "info", message: "m" }]);
  const junit = `<testsuites><testcase name="t"><failure message="&constructor;"/></testcase></testsuites>`;
  expect(parseOutput("junit", run({ report: junit })).findings[0]!.message).toBe("t: &constructor;");
});

// Captured from `bun test --reporter=junit` (bun 1.4.5).
const BUN_JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" assertions="2" failures="1" skipped="1" time="0.012349">
  <testsuite name="x.test.ts" file="x.test.ts" tests="3" assertions="2" failures="1" skipped="1" time="0.002575" hostname="h">
    <testsuite name="math" file="x.test.ts" line="2" tests="3" assertions="2" failures="1" skipped="1" time="0" hostname="h">
      <testcase name="adds" classname="math" time="0.000352" file="x.test.ts" line="3" assertions="1">
        <failure type="AssertionError" message="expect(received).toBe(expected)&#10;&#10;Expected: 3&#10;Received: 2&#10;">AssertionError: expect(received).toBe(expected)&#10;&#10;Expected: 3&#10;Received: 2&#10;&#10;      at x.test.ts:3:38&#10;</failure>
      </testcase>
      <testcase name="ok" classname="math" time="0.000026" file="x.test.ts" line="4" assertions="1" />
      <testcase name="later" classname="math" time="0" file="x.test.ts" line="5" assertions="0">
        <skipped />
      </testcase>
    </testsuite>
  </testsuite>
</testsuites>`;

test("junit: one error per failed test case, with the assertion as the detail", () => {
  const outcome = parseOutput("junit", run({ report: BUN_JUNIT }));
  expect(outcome.status).toBe("failed");
  expect(outcome.findings).toEqual([
    {
      severity: "error",
      message: "math > adds: expect(received).toBe(expected)",
      rule: "test",
      path: "x.test.ts",
      line: 3,
      detail: "AssertionError: expect(received).toBe(expected)\n\nExpected: 3\nReceived: 2\n\n      at x.test.ts:3:38",
    },
  ]);
  const passing = `<testsuites><testsuite name="a"><testcase name="t &amp; u" file="a.test.ts"/></testsuite></testsuites>`;
  expect(parseOutput("junit", run({ report: passing, code: 0 })).status).toBe("passed");
  // A test file that throws while loading leaves no report at all.
  expect(parseOutput("junit", run({ stderr: "error: boom" })).status).toBe("error");
});

test("junit: unclosed tags and a report too big to read stay fast", () => {
  const unclosed = (n: number) => `<testsuites>${'<testcase name="a"><failure x>'.repeat(n)}`;
  const longTag = `<testsuites><testcase name="b" ${"a".repeat(300_000)}><failure>`;
  const started = performance.now();
  const findings = parseOutput("junit", run({ report: unclosed(20_000) })).findings;
  expect(parseOutput("junit", run({ report: longTag })).findings).toEqual([{ severity: "error", message: "b: failed", rule: "test" }]);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(findings.length).toBe(20_000);
  expect(findings[0]).toEqual({ severity: "error", message: "a: failed", rule: "test" });
  const huge = `<testsuites>${" ".repeat(9_000_000)}</testsuites>`;
  expect(parseOutput("junit", run({ report: huge, code: 0 })).status).toBe("error");
});

test("sarif: relative URIs map to workspace paths, through their base id when given", () => {
  const report = JSON.stringify({
    version: "2.1.0",
    runs: [
      {
        originalUriBaseIds: { SRCROOT: { uri: "file:///work/app/src/" } },
        results: [
          { ruleId: "CWE-79", level: "error", message: { text: "XSS\nmore" }, locations: [{ physicalLocation: { artifactLocation: { uri: "web/page%20one.ts", uriBaseId: "SRCROOT" }, region: { startLine: 7, startColumn: 2 } } }] },
          { ruleId: "R2", message: { text: "loose" }, locations: [{ physicalLocation: { artifactLocation: { uri: "lib/a.py" }, region: { startLine: 1 } } }] },
          { ruleId: "R3", level: "note", message: { text: "fyi" }, locations: [{ physicalLocation: { artifactLocation: { uri: "file:///work/app/b.ts" } } }] },
        ],
      },
    ],
  });
  const outcome = parseOutput("sarif", run({ report }));
  expect(outcome.findings).toEqual([
    { severity: "error", message: "XSS", rule: "CWE-79", path: "src/web/page one.ts", line: 7, column: 2 },
    { severity: "warning", message: "loose", rule: "R2", path: "lib/a.py", line: 1 },
    { severity: "info", message: "fyi", rule: "R3", path: "b.ts" },
  ]);
  expect(outcome.summary).toBe("1 error and 2 other findings in 3 files");
});
