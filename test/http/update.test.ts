import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpDeps } from "../../src/http/routes.ts";
import { updateCheckFile } from "../../src/http/update.ts";
import * as gh from "../../src/service/gh.ts";
import { type FakeRelease, fakeRelease } from "../update/fake-release.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let release: FakeRelease;
let home: string;
const realEnv = { DESK_DEV: process.env.DESK_DEV, DESK_UPDATE_FAKE: process.env.DESK_UPDATE_FAKE };

// A desk from this checkout, which asks for releases only through the dev fake.
function start(withFake: boolean) {
  release = fakeRelease("v99.0.0", {});
  if (withFake) Object.assign(process.env, release.env);
  desk = startDesk();
  (desk.deps as HttpDeps).settingsFile = join(home, "settings.json");
}

beforeEach(() => void (home = realpathSync(mkdtempSync(join(tmpdir(), "desk-update-home-")))));

afterEach(() => {
  desk.stop();
  release.stop();
  for (const [name, value] of Object.entries(realEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const getUpdate = async () => (await fetch(`http://${desk.host}/api/update`, { headers: desk.headers })).json();
const askedGitHub = () => release.asked.filter((path) => path.endsWith("/releases/latest")).length;

test("the status bar learns of a newer release, and desk asks once however often the page does", async () => {
  start(true);
  expect(await getUpdate()).toEqual({ available: "99.0.0", check: true, homebrew: false });
  expect(await getUpdate()).toEqual({ available: "99.0.0", check: true, homebrew: false });
  expect(askedGitHub()).toBe(1);
  expect(existsSync(updateCheckFile(desk.deps as HttpDeps))).toBe(true);
});

test("with updates.check off in settings.json nothing is asked or offered", async () => {
  start(true);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ updates: { check: false, homebrew: false } }));
  expect(await getUpdate()).toEqual({ available: null, check: false, homebrew: false });
  expect(askedGitHub()).toBe(0);
});

// A typo in a hand edit, or a value an older desk's schema rejects after a rollback.
test("a settings.json that doesn't parse or fails the schema counts as the check off", async () => {
  start(true);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ updates: { check: false, homebrew: false }, defaults: { effort: "hgih" } }));
  expect(await getUpdate()).toEqual({ available: null, check: false, homebrew: false });
  writeFileSync(join(home, "settings.json"), "{ not json");
  expect(await getUpdate()).toEqual({ available: null, check: false, homebrew: false });
  expect(askedGitHub()).toBe(0);
});

test("a desk run from a checkout never asks GitHub", async () => {
  start(false);
  expect(await getUpdate()).toEqual({ available: null, check: true, homebrew: false });
  expect(existsSync(updateCheckFile(desk.deps as HttpDeps))).toBe(false);
});

// gh would block desk's whole event loop while it runs, so only the terminal's desk update uses it.
test("while the repo is private (404) the daily check knows of no update and never runs gh", async () => {
  start(true);
  release.tag = null;
  const runGh = spyOn(gh, "runGh").mockImplementation(() => ({ code: 0, stdout: "v99.0.0\n", stderr: "" }));
  try {
    expect(await getUpdate()).toEqual({ available: null, check: true, homebrew: false });
    expect(runGh).not.toHaveBeenCalled();
  } finally {
    runGh.mockRestore();
  }
});

test("the route needs a session", async () => {
  start(true);
  expect((await fetch(`http://${desk.host}/api/update`)).status).toBe(401);
});
