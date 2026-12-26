// Runs before every test file (bunfig.toml). It lives in test/sandbox/, a guard
// rail, because a preload runs first in every `bun test` and a chat's command
// must not be able to write it. A plain `bun test` has no DESK_HOME, so
// src/config.ts would point at the owner's real ~/.desk, where settings such
// as the sandbox switch can change what a test does. Set over whatever the
// shell has, since a shell's DESK_HOME is a real one too. A test that needs
// its own folder sets config.home or DESK_HOME itself.
import { afterAll } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-test-home-")));
process.env.DESK_HOME = testHome;
// "exit" never fires under bun test; afterAll in a preload runs once the last file ends.
afterAll(() => rmSync(testHome, { recursive: true, force: true }));
