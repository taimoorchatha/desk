import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { config } from "../src/config.ts";
import { isProtected } from "../src/sandbox/index.ts";

test("a test process never points at the owner's real ~/.desk", () => {
  expect(config.home).not.toBe(join(homedir(), ".desk"));
  expect(basename(config.home)).toStartWith("desk-test-home-");
  expect(process.env.DESK_HOME).toBe(config.home);
  expect(statSync(config.home).isDirectory()).toBe(true);
});

// A preload runs before every `bun test`, outside the sandbox. If a chat's
// command could write one, it would run on the owner's next test run.
test("every file bunfig.toml preloads is a guard rail a chat's command can't write", () => {
  const checkout = resolve(import.meta.dir, "..");
  const bunfig = Bun.TOML.parse(readFileSync(join(checkout, "bunfig.toml"), "utf8")) as { test?: { preload?: string[] } };
  const preloads = bunfig.test?.preload ?? [];
  expect(preloads.length).toBeGreaterThan(0);
  for (const file of preloads) expect(isProtected(resolve(checkout, file))).toBe(true);
});
