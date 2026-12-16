import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { protectedPaths } from "../src/sandbox/index.ts";

const checkout = resolve(import.meta.dir, "..");
const fakeHome = mkdtempSync(join(tmpdir(), "desk-contributing-"));
const savedHome = process.env.HOME;

beforeAll(() => {
  process.env.HOME = fakeHome;
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

// A contributor reads CONTRIBUTING.md to learn which files need the owner's
// approval, so it must name every guard rail the sandbox protects.
test("CONTRIBUTING names every guard rail", () => {
  const contributing = readFileSync(join(checkout, "CONTRIBUTING.md"), "utf8");
  const guardRails = protectedPaths().filter((path) => path.startsWith(checkout + "/"));
  const names = guardRails.map((path) => relative(checkout, path));
  const missing = names.filter((name) => !contributing.includes("`" + name));
  expect(names.length).toBeGreaterThan(0);
  expect(missing).toEqual([]);
});
