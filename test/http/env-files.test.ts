// The owner's readEnvFiles switch: only the guarded settings route writes it,
// and the rest of permissions.json is kept.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnvFileRoutes } from "../../src/http/env-files.ts";
import { envFilesReadable, loadRules } from "../../src/permissions/rules.ts";
import { startDesk } from "./server.ts";

const base = mkdtempSync(join(tmpdir(), "desk-envroute-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function deskWith(file: string, signedIn = true) {
  return startDesk({ signedIn, extraRoutes: (guard) => createEnvFileRoutes({ guard, permissionsFile: file }) });
}

function put(desk: ReturnType<typeof deskWith>, body: unknown) {
  const init = { method: "PUT", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) };
  return fetch(`http://${desk.host}/api/settings/env-files`, init);
}

test("the owner turns a workspace's switch on and off; the rules and other settings stay", async () => {
  const file = join(base, "on-off.json");
  const deny = { tool: "run_command", match: "rm *", effect: "deny" };
  writeFileSync(file, JSON.stringify({ rules: [deny], peers: { mode: "own_rules" } }));
  const desk = deskWith(file);
  try {
    expect(await (await desk.api("/api/settings/env-files")).json()).toEqual({});
    expect((await put(desk, { workspace: "/w1", on: true })).status).toBe(200);
    expect(await (await desk.api("/api/settings/env-files")).json()).toEqual({ "/w1": true });
    expect(envFilesReadable(file, "/w1")).toBe(true);
    expect(envFilesReadable(file, "/w2")).toBe(false);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved).toEqual({ rules: [deny], peers: { mode: "own_rules" }, readEnvFiles: { "/w1": true } });
    expect(loadRules(file)).toEqual([deny as any]);

    await put(desk, { workspace: "/w1", on: false });
    expect(envFilesReadable(file, "/w1")).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8")).readEnvFiles).toEqual({});
  } finally {
    desk.stop();
  }
});

test("a request without the owner's session can't turn it on", async () => {
  const file = join(base, "signed-out.json");
  const desk = deskWith(file, false);
  try {
    const res = await put(desk, { workspace: "/w1", on: true });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(envFilesReadable(file, "/w1")).toBe(false);
  } finally {
    desk.stop();
  }
});

test("a broken file is left alone and keeps .env files hidden", async () => {
  const file = join(base, "broken.json");
  writeFileSync(file, '{"rules": [], "readEnvFiles": {"/w1": "yes"}');
  const desk = deskWith(file);
  try {
    expect((await put(desk, { workspace: "/w1", on: true })).status).toBe(409);
    expect((await desk.api("/api/settings/env-files")).status).toBe(409);
    expect(readFileSync(file, "utf8")).toBe('{"rules": [], "readEnvFiles": {"/w1": "yes"}');
    expect(envFilesReadable(file, "/w1")).toBe(false);
    expect((await put(desk, { workspace: "", on: "yes" })).status).toBe(400);
  } finally {
    desk.stop();
  }
});
