// "Skills run without asking" over HTTP (#120): on as shipped; the owner's
// guarded route turns it off as a version of permissions.json, after which
// the skill tool asks and the row reads tightened; a misspelt field is
// refused; and nobody signed out can reach the route.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuardRailRoutes } from "../../src/http/guard-rails.ts";
import type { GuardRail } from "../../src/permissions/guard-rails.ts";
import { check } from "../../src/permissions/rules.ts";
import { ownerRulesWithSwitches } from "../../src/permissions/skills-switch.ts";
import { startDesk } from "./server.ts";

type State = { rails: GuardRail[]; versions: string[]; skills: { runWithoutAsking: boolean } | null };
let home: string;
let file: string;
let desk: ReturnType<typeof startDesk>;

function start(signedIn = true) {
  const settingsFile = join(home, "settings.json");
  desk = startDesk({ signedIn, extraRoutes: (guard: any) => createGuardRailRoutes({ guard, permissionsFile: file, settingsFile }) });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-skills-http-"));
  file = join(home, "permissions.json");
});
afterEach(() => {
  desk.stop();
  rmSync(home, { recursive: true, force: true });
});

function put(body: unknown): Promise<Response> {
  const headers = { ...desk.headers, "content-type": "application/json" };
  return fetch(`http://${desk.host}/api/guard-rails/skills`, { method: "PUT", headers, body: JSON.stringify(body) });
}
const state = async (res?: Response) => (await (res ?? (await desk.api("/api/guard-rails"))).json()) as State;
const row = (rails: GuardRail[]) => rails.find((each) => each.id === "skills-unasked")!;
const skill = () => check(ownerRulesWithSwitches(file), [], "skill", { name: "greet" }, home).effect;

test("on as shipped; the owner turns it off as a version, and the skill tool then asks", async () => {
  start();
  const shipped = await state();
  expect(shipped.skills).toEqual({ runWithoutAsking: true });
  expect(row(shipped.rails).state).toBe("default");
  expect(skill()).toBe("allow");

  const off = await state(await put({ runWithoutAsking: false }));
  expect(off.skills).toEqual({ runWithoutAsking: false });
  expect(row(off.rails).state).toBe("tightened");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [], skills: { runWithoutAsking: false } });
  expect(skill()).toBe("ask");

  const on = await state(await put({ runWithoutAsking: true }));
  expect(on.skills).toEqual({ runWithoutAsking: true });
  expect(on.versions.length).toBe(1);
  expect(skill()).toBe("allow");
});

test("a misspelt field is refused and writes nothing", async () => {
  start();
  const res = await put({ runWithoutAskin: false });
  expect(res.status).toBe(400);
  expect((await state()).skills).toEqual({ runWithoutAsking: true });
});

test("signed out, the route is refused", async () => {
  start(false);
  const res = await put({ runWithoutAsking: false });
  expect(res.status).toBe(401);
  expect(skill()).toBe("allow");
});
