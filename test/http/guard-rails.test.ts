// Settings → Guard rails over HTTP: the owner reads every guard rail's state
// and restores an earlier permissions.json. Nobody else can do either.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnvFileRoutes } from "../../src/http/env-files.ts";
import { createGuardRailRoutes } from "../../src/http/guard-rails.ts";
import type { GuardRail } from "../../src/permissions/guard-rails.ts";
import { startDesk } from "./server.ts";

const KEY = "sk-ant-api03-guard-rails-test-key";
const networkAllow = { tool: "run_command", match: "network", effect: "allow" };
type State = { rails: GuardRail[]; versions: string[] };
let home: string;
let file: string;
let desk: ReturnType<typeof startDesk>;

// A fake desk home, so no test reads the owner's own files.
function start(signedIn = true) {
  const settingsFile = join(home, "settings.json");
  const routes = (guard: any) => ({
    ...createGuardRailRoutes({ guard, permissionsFile: file, settingsFile }),
    ...createEnvFileRoutes({ guard, permissionsFile: file }),
  });
  desk = startDesk({ signedIn, extraRoutes: routes });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-rails-http-"));
  file = join(home, "permissions.json");
  writeFileSync(join(home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: KEY } }));
});
afterEach(() => {
  desk.stop();
  rmSync(home, { recursive: true, force: true });
});

function send(method: "PUT" | "POST", path: string, body: unknown): Promise<Response> {
  const headers = { ...desk.headers, "content-type": "application/json" };
  return fetch(`http://${desk.host}${path}`, { method, headers, body: JSON.stringify(body) });
}
const state = async (res?: Response) => (await (res ?? (await desk.api("/api/guard-rails"))).json()) as State;
const loosened = (rails: GuardRail[]) => rails.filter((row) => row.state === "loosened").map((row) => row.id);

test("the owner reads every guard rail; a network allow rule shows as loosened with its source", async () => {
  start();
  const shipped = await state();
  expect(shipped.rails.length).toBeGreaterThan(20);
  expect(shipped.versions).toEqual([]);
  const before = loosened(shipped.rails);
  expect(before).not.toContain("network");

  writeFileSync(file, JSON.stringify({ rules: [networkAllow] }));
  const { rails } = await state();
  expect(loosened(rails)).toContain("network");
  expect(loosened(rails)).toHaveLength(before.length + 1);
  expect(rails.find((row) => row.id === "network")!.source).toBe(`${file}, rule 1 ${JSON.stringify(networkAllow)}`);
});

test("a switch flipped in Settings can be undone: its version is listed, and Restore brings the file back", async () => {
  const original = JSON.stringify({ rules: [{ tool: "run_command", match: "rm *", effect: "deny" }] });
  writeFileSync(file, original);
  start();
  expect((await send("PUT", "/api/settings/env-files", { workspace: "/w1", on: true })).status).toBe(200);
  const flipped = await state();
  expect(loosened(flipped.rails)).toContain("env-files");
  expect(flipped.versions).toHaveLength(1);

  const res = await send("POST", "/api/guard-rails/restore", { stamp: flipped.versions[0] });
  expect(res.status).toBe(200);
  const restored = await state(res);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(loosened(restored.rails)).not.toContain("env-files");
  // The restore kept the loosened file as a version too, so it can be undone as well.
  expect(restored.versions).toHaveLength(2);
});

test("only a saved version restores, and never one desk couldn't load", async () => {
  writeFileSync(file, JSON.stringify({ rules: [] }));
  start();
  await send("PUT", "/api/settings/env-files", { workspace: "/w1", on: true });
  expect((await send("POST", "/api/guard-rails/restore", { stamp: "../../credentials" })).status).toBe(404);
  expect((await send("POST", "/api/guard-rails/restore", { stamp: "2020-01-01T00:00:00.000Z" })).status).toBe(404);
  expect((await send("POST", "/api/guard-rails/restore", { stamp: 7 })).status).toBe(400);

  // The owner breaks the file by hand, restores the good version, then asks for the broken one back.
  writeFileSync(file, "{ broken");
  expect((await state()).rails.map((row) => row.id)).toContain("permissions-file");
  const good = (await state()).versions[0]!;
  const fixed = await state(await send("POST", "/api/guard-rails/restore", { stamp: good }));
  expect(fixed.rails.map((row) => row.id)).not.toContain("permissions-file");
  const res = await send("POST", "/api/guard-rails/restore", { stamp: fixed.versions[0] });
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("Nothing was written");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [] });
});

test("without the owner's session nothing is shown and nothing is restored", async () => {
  writeFileSync(file, JSON.stringify({ rules: [] }));
  start();
  await send("PUT", "/api/settings/env-files", { workspace: "/w1", on: true });
  const { versions } = await state();
  const loose = readFileSync(file, "utf8");
  desk.stop();

  start(false);
  const get = await desk.api("/api/guard-rails");
  expect(get.status).toBe(401);
  expect(await get.text()).not.toContain("env-files");
  expect(get.headers.get("Cache-Control")).toBe("no-store");
  const post = await send("POST", "/api/guard-rails/restore", { stamp: versions[0] });
  expect(post.status).toBeGreaterThanOrEqual(400);
  expect(readFileSync(file, "utf8")).toBe(loose);
});

test("no response holds the model key, or anything else the owner keeps in the file", async () => {
  // The yolo section is checked strictly, so the key sits in a field it has.
  writeFileSync(file, JSON.stringify({ rules: [networkAllow], note: KEY, yolo: { alwaysAsk: [{ tool: KEY }] } }));
  start();
  await send("PUT", "/api/settings/env-files", { workspace: "/w1", on: true });
  const get = await desk.api("/api/guard-rails");
  const text = await get.text();
  expect(text).toContain("env-files");
  expect(text).not.toContain(KEY);
  expect(get.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const stamp = (JSON.parse(text) as State).versions[0];
  expect(await (await send("POST", "/api/guard-rails/restore", { stamp })).text()).not.toContain(KEY);
});

test("the owner edits YOLO's switches: each write is a version, null resets a field, and the rows follow", async () => {
  writeFileSync(file, JSON.stringify({ rules: [], yolo: { alwaysAsk: [{ tool: "run_command", match: "git push*" }] } }));
  start();
  const shipped = await state();
  expect(shipped.rails.find((row) => row.id === "yolo-dev-checkout")).toMatchObject({ state: "default", detail: "Refused." });
  expect((shipped as any).yolo).toMatchObject({ riskCheck: true, capTokens: 2_000_000, inDevCheckout: false });
  expect((shipped as any).yolo.alwaysAsk).toBeUndefined();

  const res = await send("PUT", "/api/guard-rails/yolo", { inDevCheckout: true, riskCheck: false, capTokens: 500_000 });
  expect(res.status).toBe(200);
  const edited = await state(res);
  expect(JSON.parse(readFileSync(file, "utf8")).yolo).toEqual({ alwaysAsk: [{ tool: "run_command", match: "git push*" }], inDevCheckout: true, riskCheck: false, capTokens: 500_000 });
  expect(edited.versions).toHaveLength(1);
  expect(loosened(edited.rails)).toEqual(expect.arrayContaining(["yolo-dev-checkout", "yolo-risk-check"]));
  expect((edited as any).yolo).toMatchObject({ inDevCheckout: true, riskCheck: false, capTokens: 500_000 });

  const reset = await state(await send("PUT", "/api/guard-rails/yolo", { inDevCheckout: null, riskCheck: null }));
  expect(JSON.parse(readFileSync(file, "utf8")).yolo).toEqual({ alwaysAsk: [{ tool: "run_command", match: "git push*" }], capTokens: 500_000 });
  expect(loosened(reset.rails)).not.toContain("yolo-dev-checkout");
  expect(reset.versions).toHaveLength(2);
  // The first edit's version is the file before it, so Restore undoes the edit.
  await send("POST", "/api/guard-rails/restore", { stamp: reset.versions[1] });
  expect(JSON.parse(readFileSync(file, "utf8")).yolo.capTokens).toBeUndefined();
});

test("a YOLO edit that isn't valid changes nothing, and a broken file is left alone", async () => {
  const original = JSON.stringify({ rules: [] });
  writeFileSync(file, original);
  start();
  for (const body of [{ capTokens: "lots" }, { inDevCheckout: "yes" }, { inDevChekout: true }, { inDevChekout: null }, []]) {
    expect((await send("PUT", "/api/guard-rails/yolo", body)).status).toBe(400);
  }
  expect(readFileSync(file, "utf8")).toBe(original);
  writeFileSync(file, "{ broken");
  const res = await send("PUT", "/api/guard-rails/yolo", { riskCheck: false });
  expect(res.status).toBe(409);
  expect(readFileSync(file, "utf8")).toBe("{ broken");
  expect(((await state()) as any).yolo).toBeNull();
});

test("without the owner's session YOLO's switches can't be written", async () => {
  writeFileSync(file, JSON.stringify({ rules: [] }));
  start(false);
  const res = await send("PUT", "/api/guard-rails/yolo", { inDevCheckout: true });
  expect(res.status).toBe(401);
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ rules: [] }));
});

test("the owner turns the terminal on and off: each write is a version, and the row and fields follow", async () => {
  writeFileSync(file, JSON.stringify({ rules: [], yolo: { riskCheck: false } }));
  start();
  const shipped = await state();
  expect(loosened(shipped.rails)).not.toContain("terminal");
  expect((shipped as any).terminal).toEqual({ on: false, inDevMode: false, maxRunning: 6, scrollbackKB: 1024 });

  const on = await send("PUT", "/api/guard-rails/terminal", { on: true, shell: "/bin/zsh", maxRunning: 2 });
  expect(on.status).toBe(200);
  const edited = await state(on);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [], yolo: { riskCheck: false }, terminal: { on: true, shell: "/bin/zsh", maxRunning: 2 } });
  expect(loosened(edited.rails)).toContain("terminal");
  expect((edited as any).terminal).toEqual({ on: true, inDevMode: false, shell: "/bin/zsh", maxRunning: 2, scrollbackKB: 1024 });
  expect(edited.versions).toHaveLength(1);

  const off = await state(await send("PUT", "/api/guard-rails/terminal", { on: null, shell: null }));
  expect(JSON.parse(readFileSync(file, "utf8")).terminal).toEqual({ maxRunning: 2 });
  expect(loosened(off.rails)).not.toContain("terminal");
  expect(off.versions).toHaveLength(2);
});

test("a terminal edit that isn't valid changes nothing, and nobody but the owner can make one", async () => {
  const original = JSON.stringify({ rules: [] });
  writeFileSync(file, original);
  start();
  const bad = [{ on: "yes" }, { shell: "zsh" }, { scrollbackKB: 9000 }, { maxRunning: 0 }, { onn: true }, { onn: null }, []];
  for (const body of bad) expect((await send("PUT", "/api/guard-rails/terminal", body)).status).toBe(400);
  expect(readFileSync(file, "utf8")).toBe(original);
  desk.stop();

  start(false);
  expect((await send("PUT", "/api/guard-rails/terminal", { on: true })).status).toBe(401);
  expect(readFileSync(file, "utf8")).toBe(original);
});

// Signed out, so the handler never runs and desk's real home is never read:
// 401 rather than 404 shows the route is served, and guarded.
test("desk serves the guard-rail routes behind the guard", async () => {
  desk = startDesk({ signedIn: false });
  expect((await desk.api("/api/guard-rails")).status).toBe(401);
  expect((await send("POST", "/api/guard-rails/restore", { stamp: "x" })).status).toBe(401);
  expect((await send("PUT", "/api/guard-rails/terminal", { on: true })).status).toBe(401);
  expect((await desk.api("/api/no-such-route")).status).toBe(404);
});
