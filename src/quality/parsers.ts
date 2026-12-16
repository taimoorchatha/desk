// Readers for check output: each turns what a tool printed into findings.
// A parser never throws: output it can't read gives status "error" with one
// warning and the tail, so a broken check never starts a fix round.
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { isInside } from "../tools/paths.ts";
import type { CheckOutcome, Finding, Severity } from "./check.ts";

export type ParserInput = {
  check: string;
  stdout: string;
  stderr: string;
  report?: string; // the reporter file, for checks that write one; undefined when it is missing
  code: number | null;
  workspace: string;
  severity: Severity; // for formats that don't give one
};

type Parse = (input: ParserInput) => Finding[];

const TAIL_LINES = 30;
const DETAIL_CHARS = 2000;

function tail(input: ParserInput): string {
  const printed = `${input.stdout}\n${input.stderr}`.trim();
  return printed.split("\n").slice(-TAIL_LINES).join("\n");
}

// Workspace-relative when inside the workspace, absolute otherwise.
export function inWorkspace(workspace: string, path: string): string {
  const full = resolve(workspace, path);
  return isInside(workspace, full) ? relative(workspace, full) : full;
}

// `file(line,col): error TS2322: message`, then indented lines that explain it.
const TSC_PLACED = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;
const TSC_GLOBAL = /^(error|warning) (TS\d+): (.*)$/;
const tsc: Parse = (input) => {
  const findings: Finding[] = [];
  for (const line of input.stdout.split("\n")) {
    const placed = TSC_PLACED.exec(line);
    const global = TSC_GLOBAL.exec(line);
    const last = findings.at(-1);
    if (placed) {
      const [, path, row, column, severity, rule, message] = placed;
      findings.push({ severity: severity as Severity, message: message!, path: inWorkspace(input.workspace, path!), line: Number(row), column: Number(column), rule });
    } else if (global) {
      findings.push({ severity: global[1] as Severity, rule: global[2], message: global[3]! });
    } else if (last && line.startsWith("  ")) {
      last.detail = [last.detail, line.trim()].filter(Boolean).join("\n").slice(0, DETAIL_CHARS);
    }
  }
  return findings;
};

// `path:line[:col]: message`, with an optional `error:` or `warning[rule]:`
// after the place. That also reads cargo's short format, go vet and pyright.
const PLACED_LINE = /^\s*([^\s:][^:]*):(\d+)(?::(\d+))?(?::| -)\s+(.*)$/;
const LEVEL = /^(error|warning|note|info)(?:\[([^\]]+)\])?:\s*(.*)$/;
const LEVELS: Record<string, Severity> = { error: "error", warning: "warning", note: "info", info: "info" };
const lines: Parse = (input) => {
  const findings: Finding[] = [];
  for (const line of `${input.stdout}\n${input.stderr}`.split("\n")) {
    const placed = PLACED_LINE.exec(line);
    if (!placed) continue;
    const [, path, row, column, rest] = placed;
    const level = LEVEL.exec(rest!);
    const severity = level ? LEVELS[level[1]!]! : input.severity;
    const message = level ? level[3]! : rest!;
    const finding: Finding = { severity, message, path: inWorkspace(input.workspace, path!), line: Number(row), rule: level?.[2] };
    if (column) finding.column = Number(column);
    findings.push(finding);
  }
  return findings;
};

const eslintReport = z.array(
  z.object({
    filePath: z.string(),
    messages: z.array(z.object({ ruleId: z.string().nullish(), severity: z.number(), message: z.string(), line: z.number().optional(), column: z.number().optional() })),
  }),
);
const eslintJson: Parse = (input) => {
  const files = eslintReport.parse(JSON.parse(input.stdout));
  return files.flatMap((file) =>
    file.messages.map((message) => ({
      severity: message.severity === 2 ? ("error" as const) : ("warning" as const),
      message: message.message,
      path: inWorkspace(input.workspace, file.filePath),
      line: message.line,
      column: message.column,
      rule: message.ruleId ?? undefined,
    })),
  );
};

// biome 2 gives a line and column. biome 1 gives a byte span into the source
// it quotes, so the line is counted in UTF-8 bytes, not UTF-16 units.
const biomeReport = z.object({
  diagnostics: z.array(
    z.object({
      category: z.string().nullish(),
      severity: z.string(),
      message: z.unknown().optional(), // biome 2: a string; biome 1: markup, with the text in description
      description: z.string().optional(),
      location: z
        .object({
          path: z.union([z.string(), z.object({ file: z.string() })]).nullish(),
          start: z.object({ line: z.number(), column: z.number() }).nullish(),
          span: z.tuple([z.number(), z.number()]).nullish(),
          sourceCode: z.string().nullish(),
        })
        .nullish(),
    }),
  ),
});
const BIOME_LEVELS: Record<string, Severity> = { fatal: "error", error: "error", warning: "warning" };
const biomeJson: Parse = (input) => {
  const report = biomeReport.parse(JSON.parse(input.stdout));
  return report.diagnostics.map((diagnostic) => {
    const { path, start, span, sourceCode } = diagnostic.location ?? {};
    const severity = Object.hasOwn(BIOME_LEVELS, diagnostic.severity) ? BIOME_LEVELS[diagnostic.severity]! : "info";
    const message = typeof diagnostic.message === "string" ? diagnostic.message : (diagnostic.description ?? diagnostic.category ?? "finding");
    const finding: Finding = { severity, message, rule: diagnostic.category ?? undefined };
    if (path) finding.path = inWorkspace(input.workspace, typeof path === "string" ? path : path.file);
    if (start) {
      finding.line = start.line;
      finding.column = start.column;
    } else if (span && typeof sourceCode === "string") {
      const before = Buffer.from(sourceCode).subarray(0, span[0]).toString();
      finding.line = before.split("\n").length;
      finding.column = before.length - before.lastIndexOf("\n");
    }
    return finding;
  });
};

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
    return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : entity;
  });
}

// The lookbehind starts a name only where a name can start: without it a long
// run of letters took quadratic time.
function xmlAttributes(text: string): Record<string, string> {
  const pairs = [...text.matchAll(/(?<![\w:-])([\w:-]+)="([^"]*)"/g)].map((match) => [match[1]!, decodeXml(match[2]!)]);
  return Object.fromEntries(pairs);
}

// The report sits where the tests can write it, so it is walked with indexOf,
// never a backtracking regex: one took quadratic time on unclosed tags.
const MAX_REPORT_CHARS = 8_000_000;
type XmlElement = { attributes: string; body: string };

// `piece` opens with `<name` and runs to where the next sibling would begin;
// the element ends at its close tag, or at the end of the piece without one.
function xmlElement(piece: string, name: string): XmlElement | undefined {
  const tagEnd = piece.indexOf(">");
  if (tagEnd === -1) return undefined;
  const isSelfClosed = piece[tagEnd - 1] === "/";
  const attributes = piece.slice(name.length + 1, isSelfClosed ? tagEnd - 1 : tagEnd);
  if (isSelfClosed) return { attributes, body: "" };
  const body = piece.slice(tagEnd + 1);
  const close = body.indexOf(`</${name}>`);
  return { attributes, body: close === -1 ? body : body.slice(0, close) };
}

function failureIn(testCase: string): XmlElement | undefined {
  const starts = [testCase.indexOf("<failure"), testCase.indexOf("<error")].filter((at) => at !== -1);
  if (starts.length === 0) return undefined;
  const start = Math.min(...starts);
  return xmlElement(testCase.slice(start), testCase.startsWith("<failure", start) ? "failure" : "error");
}

// JUnit XML as bun test and vitest write it: one finding per failed test case.
const junit: Parse = (input) => {
  const report = input.report ?? "";
  if (report.length > MAX_REPORT_CHARS) throw new Error("JUnit report too big to read");
  if (!/<testsuites?\b/.test(report)) throw new Error("not a JUnit report");
  const findings: Finding[] = [];
  for (let start = report.indexOf("<testcase"); start !== -1; ) {
    const next = report.indexOf("<testcase", start + 1);
    const testCase = xmlElement(report.slice(start, next === -1 ? undefined : next), "testcase");
    start = next;
    const failure = testCase && failureIn(testCase.body);
    if (!failure) continue;
    const test = xmlAttributes(testCase.attributes);
    const why = xmlAttributes(failure.attributes).message ?? "failed";
    const name = [test.classname, test.name].filter(Boolean).join(" > ");
    const finding: Finding = { severity: "error", message: `${name}: ${why.split("\n")[0]}`, rule: "test" };
    if (test.file) finding.path = inWorkspace(input.workspace, test.file);
    if (test.line) finding.line = Number(test.line);
    const detail = decodeXml(failure.body.replace(/^<!\[CDATA\[|\]\]>$/g, "")).trim();
    if (detail) finding.detail = detail.slice(0, DETAIL_CHARS);
    findings.push(finding);
  }
  return findings;
};

const sarifLocation = z.object({
  physicalLocation: z
    .object({
      artifactLocation: z.object({ uri: z.string(), uriBaseId: z.string().optional() }).optional(),
      region: z.object({ startLine: z.number().optional(), startColumn: z.number().optional() }).optional(),
    })
    .optional(),
});
const sarifResult = z.object({
  ruleId: z.string().optional(),
  level: z.string().optional(),
  message: z.object({ text: z.string().optional() }),
  locations: z.array(sarifLocation).optional(),
});
const sarifLog = z.object({
  runs: z.array(z.object({ originalUriBaseIds: z.record(z.string(), z.object({ uri: z.string() })).optional(), results: z.array(sarifResult).optional() })),
});
// SARIF's own default level is "warning".
const SARIF_LEVELS: Record<string, Severity> = { error: "error", warning: "warning", note: "info", none: "info" };

// A URI is absolute (file://), or relative to its base id's URI, or to the workspace.
function sarifPath(workspace: string, uri: string, base: string | undefined): string {
  if (uri.startsWith("file:")) return inWorkspace(workspace, fileURLToPath(uri));
  const root = base?.startsWith("file:") ? fileURLToPath(base) : workspace;
  return inWorkspace(workspace, resolve(root, decodeURIComponent(uri)));
}

const sarif: Parse = (input) => {
  const log = sarifLog.parse(JSON.parse(input.report ?? input.stdout));
  return log.runs.flatMap((run) =>
    (run.results ?? []).map((result) => {
      const message = result.message.text ?? result.ruleId ?? "finding";
      const level = result.level ?? "warning";
      const severity = Object.hasOwn(SARIF_LEVELS, level) ? SARIF_LEVELS[level]! : "warning";
      const finding: Finding = { severity, message: message.split("\n")[0]!, rule: result.ruleId };
      const place = result.locations?.[0]?.physicalLocation;
      const artifact = place?.artifactLocation;
      if (artifact) finding.path = sarifPath(input.workspace, artifact.uri, run.originalUriBaseIds?.[artifact.uriBaseId ?? ""]?.uri);
      if (place?.region?.startLine) finding.line = place.region.startLine;
      if (place?.region?.startColumn) finding.column = place.region.startColumn;
      return finding;
    }),
  );
};

const PARSERS = { tsc, lines, "eslint-json": eslintJson, "biome-json": biomeJson, junit, sarif };
export type ParserName = keyof typeof PARSERS | "exit-code";
export const parserNames = [...Object.keys(PARSERS), "exit-code"] as ParserName[];

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function summarize(findings: Finding[]): string {
  if (findings.length === 0) return "no problems";
  const errors = findings.filter((finding) => finding.severity === "error").length;
  const others = findings.length - errors;
  const files = new Set(findings.flatMap((finding) => (finding.path ? [finding.path] : []))).size;
  const counts = others > 0 ? `${count(errors, "error")} and ${count(others, "other finding")}` : count(errors, "error");
  return `${counts} in ${count(files, "file")}`;
}

function unreadable(input: ParserInput): CheckOutcome {
  const message = `could not read ${input.check}'s output`;
  return { status: "error", summary: message, findings: [{ severity: "warning", message }], tail: tail(input) };
}

// The exit code alone: 0 passes, anything else is one finding with the tail.
function exitCode(input: ParserInput): CheckOutcome {
  if (input.code === 0) return { status: "passed", summary: "no problems", findings: [] };
  const finding: Finding = { severity: input.severity, message: `${input.check} exited with code ${input.code}`, detail: tail(input).slice(-DETAIL_CHARS) };
  return { status: "failed", summary: finding.message, findings: [finding], tail: tail(input) };
}

// A run that exits non-zero with nothing we could read is the check breaking,
// not the code failing it. Warnings alone pass, even when the tool exits
// non-zero on them (eslint --max-warnings, bandit), because they never start a round.
export function parseOutput(parser: ParserName, input: ParserInput): CheckOutcome {
  if (parser === "exit-code") return exitCode(input);
  let findings: Finding[];
  try {
    findings = PARSERS[parser](input);
  } catch {
    return unreadable(input);
  }
  const hasErrors = findings.some((finding) => finding.severity === "error");
  if (hasErrors) return { status: "failed", summary: summarize(findings), findings };
  const isUnexplained = findings.length === 0 && input.code !== 0;
  if (isUnexplained) return unreadable(input);
  return { status: "passed", summary: summarize(findings), findings };
}
