// GET /api/guard-rails says which run of desk answered, so the page can show a
// hidden "unsandboxed" warning again after a restart.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuardRailRoutes } from "../../src/http/guard-rails.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let home: string;
afterEach(() => {
  desk.stop();
  rmSync(home, { recursive: true, force: true });
});

async function startedAt(): Promise<number> {
  home = mkdtempSync(join(tmpdir(), "desk-rails-run-"));
  const routes = (guard: any) => createGuardRailRoutes({ guard, permissionsFile: join(home, "permissions.json"), settingsFile: join(home, "settings.json") });
  desk = startDesk({ extraRoutes: routes });
  const first = (await (await desk.api("/api/guard-rails")).json()).startedAt;
  const again = (await (await desk.api("/api/guard-rails")).json()).startedAt;
  expect(again).toBe(first);
  return first;
}

test("every read of one run gives the same startedAt, and a new run gives a later one", async () => {
  const before = await startedAt();
  desk.stop();
  await Bun.sleep(5);
  const after = await startedAt();
  expect(typeof before).toBe("number");
  expect(after).toBeGreaterThan(before);
});
