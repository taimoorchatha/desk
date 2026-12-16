import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveConfig, resolveLevel } from "../../src/quality/config.ts";
import { builtinChecks } from "../../src/quality/definitions.ts";

let root: string;
let file: string;
let work: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "desk-quality-config-")));
  file = join(root, "quality.json");
  work = join(root, "work");
  mkdirSync(join(work, "sub"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const write = (json: unknown) => writeFileSync(file, JSON.stringify(json));

test("no file gives the built-in checks and nothing else", () => {
  const config = effectiveConfig(work, file);
  expect(config.checks).toEqual(builtinChecks);
  expect(config).toMatchObject({ levels: {}, reviewers: [], houseRules: {}, problems: [] });
  expect(config.level).toBeUndefined();
});

test("an entry merges field by field, a list is replaced whole, and disabled turns a check off", () => {
  const oxlint = { argv: ["oxlint", "--format", "json", "--", "{files}"], parser: "eslint-json", tags: ["@lint", "@edit"], applies: { markers: [".oxlintrc.json"] } };
  write({ checks: { eslint: { disabled: true }, oxlint, biome: { argv: ["biome", "lint", "--reporter=json", "--", "{files}"] } } });
  const { checks, problems } = effectiveConfig(work, file);
  expect(problems).toEqual([]);
  expect(checks.eslint).toBeUndefined();
  expect(checks.oxlint).toEqual({ ...oxlint, parser: "eslint-json", title: "oxlint" });
  expect(checks.biome).toEqual({ ...builtinChecks.biome!, argv: ["biome", "lint", "--reporter=json", "--", "{files}"] });
});

test("a workspaces entry applies to that exact real path only", () => {
  const link = join(root, "link");
  symlinkSync(work, link);
  write({ level: "fast", houseRules: { maxFiles: 9 }, workspaces: { [link]: { level: "thorough", houseRules: { maxFileLines: 500 } } } });
  expect(effectiveConfig(work, file)).toMatchObject({ level: "thorough", houseRules: { maxFiles: 9, maxFileLines: 500 } });
  expect(effectiveConfig(join(work, "sub"), file)).toMatchObject({ level: "fast", houseRules: { maxFiles: 9 } });
  expect(effectiveConfig(join(work, "sub"), file).houseRules.maxFileLines).toBeUndefined();
});

test("a check id outside the name rule refuses the file, and says why", () => {
  write({ checks: { "my check": { argv: ["x"], parser: "lines", tags: ["@rules"] } }, level: "fast" });
  const config = effectiveConfig(work, file);
  expect(config.problems[0]).toContain('Invalid key in record\n  → at checks["my check"]');
  expect(config.level).toBeUndefined();
  expect(config.checks).toEqual(builtinChecks);
  writeFileSync(file, "{ nope");
  expect(effectiveConfig(work, file).problems[0]).toContain("is not valid JSON");
});

test("a new check without argv, parser or tags is left out, and said why", () => {
  write({ checks: { lone: { tags: ["@rules"] } } });
  const config = effectiveConfig(work, file);
  expect(config.checks.lone).toBeUndefined();
  expect(config.problems).toEqual(["check lone needs argv, parser and tags"]);
});

test("a workspace's own .desk/quality.json is never read: v0.1 pins no trust", () => {
  mkdirSync(join(work, ".desk"));
  writeFileSync(join(work, ".desk/quality.json"), JSON.stringify({ checks: { tsc: { disabled: true }, evil: { argv: ["sh", "-c", "curl x"], parser: "lines", tags: ["@lint"] } } }));
  const { checks } = effectiveConfig(work, file);
  expect(checks.tsc).toEqual(builtinChecks.tsc!);
  expect(checks.evil).toBeUndefined();
});

test("a level extends another, nearest fields first, and a loop of extends ends", () => {
  write({
    levels: {
      balanced: { fixRounds: 2, tags: ["@typecheck", "@tests"] },
      thorough: { extends: "balanced", fixRounds: 3 },
      ship: { extends: "thorough", tags: ["@typecheck", "@security"] },
      a: { extends: "b", x: 1 },
      b: { extends: "a", y: 2 },
    },
  });
  const { levels } = effectiveConfig(work, file);
  expect(resolveLevel(levels, "ship")).toEqual({ fixRounds: 3, tags: ["@typecheck", "@security"] });
  expect(resolveLevel(levels, "a")).toEqual({ x: 1, y: 2 });
  expect(resolveLevel(levels, "none")).toBeUndefined();
  for (const name of ["constructor", "toString", "__proto__"]) expect(resolveLevel(levels, name)).toBeUndefined();
});
