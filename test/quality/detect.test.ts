import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinChecks, expandArgv } from "../../src/quality/definitions.ts";
import { detectChecks } from "../../src/quality/detect.ts";

let root: string;
let home: string;
let work: string;
let savedHome: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "desk-quality-detect-")));
  home = join(root, "home");
  work = join(home, "work");
  mkdirSync(work, { recursive: true });
  savedHome = process.env.HOME;
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

function touch(path: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  return path;
}

function tool(path: string): string {
  chmodSync(touch(path), 0o755);
  return path;
}

const byId = (path: string) => Object.fromEntries(detectChecks(work, builtinChecks, path).map((detection) => [detection.id, detection]));

test("a TypeScript workspace finds tsc in node_modules and bun on PATH", () => {
  for (const name of ["tsconfig.json", "bun.lock", "package.json"]) touch(join(work, name));
  tool(join(work, "node_modules/.bin/tsc"));
  const bun = tool(join(root, "bin/bun"));
  const found = byId(join(root, "bin"));
  expect(found.tsc).toEqual({ id: "tsc", state: "found", found: "node_modules/.bin/tsc" });
  expect(found["bun-test"]).toEqual({ id: "bun-test", state: "found", found: bun });
  expect(found.eslint).toEqual({ id: "eslint", state: "missing", reason: "no eslint.config.* in the workspace" });
  expect(found.vitest!.state).toBe("missing");
  expect(found["cargo-check"]!.state).toBe("missing");
});

test("a marker with a star matches any ending; a marker without its binary is missing", () => {
  touch(join(work, "vitest.config.mts"));
  expect(byId("").vitest).toEqual({ id: "vitest", state: "missing", reason: "vitest isn't installed in the workspace" });
  tool(join(work, "node_modules/.bin/vitest"));
  expect(byId("").vitest!.state).toBe("found");
});

test("eslint, vitest, biome and prettier come only from the workspace; tsc may come from PATH", () => {
  for (const name of ["eslint.config.js", "vitest.config.ts", "biome.json", ".prettierrc", "tsconfig.json"]) touch(join(work, name));
  for (const name of ["eslint", "vitest", "biome", "prettier", "tsc"]) tool(join(root, "bin", name));
  const found = byId(join(root, "bin"));
  for (const id of ["eslint", "vitest", "biome", "biome-format", "prettier"]) expect(found[id]!.state).toBe("missing");
  expect(found.eslint).toEqual({ id: "eslint", state: "missing", reason: "eslint isn't installed in the workspace" });
  expect(found.tsc).toEqual({ id: "tsc", state: "found", found: join(root, "bin/tsc") });
});

test("a file without the execute bit, or a folder, is no binary", () => {
  for (const name of ["tsconfig.json", "Cargo.toml"]) touch(join(work, name));
  touch(join(root, "bin/tsc"));
  mkdirSync(join(root, "bin/cargo"), { recursive: true });
  const found = byId(join(root, "bin"));
  expect(found.tsc!.state).toBe("missing");
  expect(found["cargo-check"]!.state).toBe("missing");
});

test("a binary under home outside the sandbox's readable folders is reported, with the fix", () => {
  touch(join(work, "Cargo.toml"));
  const cargo = tool(join(home, "tools/bin/cargo"));
  expect(byId(join(home, "tools/bin"))["cargo-check"]).toEqual({
    id: "cargo-check",
    state: "unreadable",
    binary: cargo,
    fix: `found ${cargo}, but outside the sandbox's readable folders; add it to DESK_READABLE`,
  });
  // ~/.cargo is one of the toolchain folders the sandbox may read.
  tool(join(home, ".cargo/bin/cargo"));
  expect(byId(join(home, ".cargo/bin"))["cargo-check"]!.state).toBe("found");
});

test("files are argv entries starting with ./, so --fix lands after -- as a file", () => {
  const argv = expandArgv(builtinChecks.eslint!.argv, { files: ["--fix", "src/a b.ts", "/abs/c.ts"], tests: [], tmp: "/t" });
  expect(argv).toEqual(["eslint", "--format", "json", "--", "./--fix", "./src/a b.ts", "/abs/c.ts"]);
  const bun = expandArgv(builtinChecks["bun-test"]!.argv, { files: [], tests: ["test/a.test.ts"], tmp: "/t/run" });
  expect(bun).toEqual(["bun", "test", "--reporter=junit", "--reporter-outfile=/t/run/junit.xml", "--", "./test/a.test.ts"]);
});

test("every built-in check's id keeps to the name rule", () => {
  for (const id of Object.keys(builtinChecks)) expect(id).toMatch(/^[a-z0-9-]{1,32}$/);
});
