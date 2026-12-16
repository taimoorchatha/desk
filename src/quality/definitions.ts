// desk's built-in command checks, as data: the project's own binary with
// fixed arguments, chosen by the project's root files. desk never runs
// package.json scripts by default, because their text is the workspace's.
// See docs/spec/quality.md, "Which checks the gate runs".
import { isAbsolute } from "node:path";
import type { Severity } from "./check.ts";
import type { ParserName } from "./parsers.ts";

export type CheckDefinition = {
  title: string;
  // {files} the changed files, {tests} the test files to run, {tmp} the run's own folder
  argv: string[];
  parser: ParserName;
  tags: string[];
  // Applies when one marker (a root file name, * allowed) and the binary
  // (argv[0] unless named) are found. No markers: wherever the binary is.
  // local: the binary must be the project's own, never one from PATH.
  applies?: { markers?: string[]; binary?: string; local?: boolean };
  report?: string; // the reporter file the parser reads, in {tmp}
  env?: Record<string, string>; // {cache} is the check's build cache for this workspace
  writes?: boolean;
  timeout?: number; // seconds
  severity?: Severity; // for parsers whose output doesn't give one
};

const PYTHON = ["pyproject.toml", "setup.cfg", "requirements.txt"];
const CARGO = { CARGO_TARGET_DIR: "{cache}" };
const GO = { GOFLAGS: "-mod=readonly", GOCACHE: "{cache}" };

export const builtinChecks: Record<string, CheckDefinition> = {
  tsc: { title: "TypeScript", argv: ["tsc", "--noEmit", "--pretty", "false", "-p", "."], parser: "tsc", tags: ["@typecheck"], applies: { markers: ["tsconfig.json"] } },
  "bun-test": {
    title: "bun test",
    argv: ["bun", "test", "--reporter=junit", "--reporter-outfile={tmp}/junit.xml", "--", "{tests}"],
    parser: "junit",
    report: "junit.xml",
    tags: ["@tests"],
    applies: { markers: ["bun.lock", "bunfig.toml"] },
  },
  vitest: {
    title: "Vitest",
    argv: ["vitest", "run", "--reporter=junit", "--outputFile={tmp}/junit.xml", "{tests}"],
    parser: "junit",
    report: "junit.xml",
    tags: ["@tests"],
    applies: { markers: ["vitest.config.*"], local: true },
  },
  eslint: { title: "ESLint", argv: ["eslint", "--format", "json", "--", "{files}"], parser: "eslint-json", tags: ["@lint", "@edit"], applies: { markers: ["eslint.config.*"], local: true } },
  biome: { title: "Biome", argv: ["biome", "lint", "--reporter=json", "{files}"], parser: "biome-json", tags: ["@lint", "@edit"], applies: { markers: ["biome.json", "biome.jsonc"], local: true } },
  "biome-format": { title: "Biome format", argv: ["biome", "format", "--write", "{files}"], parser: "exit-code", tags: ["@format"], writes: true, applies: { markers: ["biome.json", "biome.jsonc"], local: true } },
  prettier: {
    title: "Prettier",
    argv: ["prettier", "--write", "--", "{files}"],
    parser: "exit-code",
    tags: ["@format"],
    writes: true,
    applies: { markers: [".prettierrc", ".prettierrc.*", "prettier.config.*"], local: true },
  },
  ruff: { title: "Ruff", argv: ["ruff", "check", "--output-format=sarif", "--", "{files}"], parser: "sarif", tags: ["@lint", "@edit"], applies: { markers: ["ruff.toml", ".ruff.toml", ...PYTHON] } },
  pyright: { title: "Pyright", argv: ["pyright"], parser: "lines", tags: ["@typecheck"], applies: { markers: ["pyrightconfig.json", ...PYTHON] } },
  pytest: { title: "pytest", argv: ["pytest", "--junitxml={tmp}/junit.xml", "--", "{tests}"], parser: "junit", report: "junit.xml", tags: ["@tests"], applies: { markers: ["pytest.ini", "conftest.py", ...PYTHON] } },
  "cargo-check": { title: "cargo check", argv: ["cargo", "check", "--offline", "--message-format=short"], parser: "lines", env: CARGO, tags: ["@typecheck"], applies: { markers: ["Cargo.toml"] } },
  clippy: { title: "Clippy", argv: ["cargo", "clippy", "--offline", "--message-format=short"], parser: "lines", env: CARGO, tags: ["@lint"], applies: { markers: ["Cargo.toml"] } },
  "cargo-test": { title: "cargo test", argv: ["cargo", "test", "--offline"], parser: "exit-code", env: CARGO, tags: ["@tests"], applies: { markers: ["Cargo.toml"] } },
  rustfmt: { title: "rustfmt", argv: ["cargo", "fmt"], parser: "exit-code", tags: ["@format"], writes: true, applies: { markers: ["Cargo.toml"] } },
  "go-vet": { title: "go vet", argv: ["go", "vet", "./..."], parser: "lines", env: GO, tags: ["@lint"], applies: { markers: ["go.mod"] } },
  "go-test": { title: "go test", argv: ["go", "test", "./..."], parser: "exit-code", env: GO, tags: ["@tests"], applies: { markers: ["go.mod"] } },
  gofmt: { title: "gofmt", argv: ["gofmt", "-w", "{files}"], parser: "exit-code", tags: ["@format"], writes: true, applies: { markers: ["go.mod"] } },
};

// Each file is one argv entry, never shell text, and starts with ./ so that a
// file named --fix can't read as a flag, nor a path as bun test's name filter.
function asArgument(path: string): string {
  return isAbsolute(path) ? path : `./${path}`;
}

export function expandArgv(argv: string[], places: { files: string[]; tests: string[]; tmp: string }): string[] {
  return argv.flatMap((part) => {
    if (part === "{files}") return places.files.map(asArgument);
    if (part === "{tests}") return places.tests.map(asArgument);
    return [part.replaceAll("{tmp}", places.tmp)];
  });
}
