import { afterAll, afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import type { Connection } from "../../src/llm/connection.ts";
import { createPeerRoutes } from "../../src/http/peers.ts";
import { isFramed } from "../../src/web/framed.ts";
import { freePort, leash, signIn, startDesk as startRealDesk, tempHome } from "../cli/run.ts";
import { startDesk } from "./server.ts";

const mainPath = join(import.meta.dir, "../../src/main.ts");
const { base, env } = tempHome();
afterAll(() => rmSync(base, { recursive: true, force: true }));

let desk: ReturnType<typeof startDesk> | undefined;

afterEach(() => {
  desk?.stop();
  desk = undefined;
});

function expectSecurityHeaders(res: Response) {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
}

// Bad bodies are refused before the connection is touched, so none is needed.
const withCredentials = { extraRoutes: (guard: any) => createCredentialRoutes({ guard, connection: {} as Connection }) };

test("a guarded answer carries the security headers", async () => {
  desk = startDesk();
  const res = await desk.api("/api/threads");
  expect(res.status).toBe(200);
  expectSecurityHeaders(res);
});

test("a guarded handler's own refusal carries them too", async () => {
  desk = startDesk();
  const res = await desk.api("/api/threads/nope/stop", {});
  expect(res.status).toBe(404);
  expectSecurityHeaders(res);
});

test("the guard's refusals carry them", async () => {
  desk = startDesk({ signedIn: false });
  const unsigned = await desk.api("/api/threads");
  expect(unsigned.status).toBe(401);
  expectSecurityHeaders(unsigned);

  const wrongHost = await fetch(`http://${desk.host}/api/threads`, { headers: { host: "evil.example" } });
  expect(wrongHost.status).toBe(421);
  expectSecurityHeaders(wrongHost);
});

test("the setup page's refusal carries them", async () => {
  desk = startDesk();
  const res = await fetch(`http://${desk.host}/setup?code=wrong`, { headers: { host: desk.host }, redirect: "manual" });
  expect(res.status).toBe(403);
  expectSecurityHeaders(res);
});

test("the credential routes carry them, refused or answered", async () => {
  desk = startDesk({ ...withCredentials, signedIn: false });
  const unsigned = await desk.api("/api/credentials", { provider: "anthropic", apiKey: "k" });
  expect(unsigned.status).toBe(401);
  expectSecurityHeaders(unsigned);
  desk.stop();

  desk = startDesk(withCredentials);
  const badBody = await desk.api("/api/credentials", { provider: "other" });
  expect(badBody.status).toBe(400);
  expectSecurityHeaders(badBody);
  const check = await fetch(`http://${desk.host}/api/credentials/check`, { method: "POST", headers: { host: desk.host } });
  expect(check.status).toBe(403);
  expectSecurityHeaders(check);
});

test("the peers routes carry them, refused or answered", async () => {
  const withPeers = { extraRoutes: (guard: any, deps: any) => createPeerRoutes({ ...deps, guard }) };
  desk = startDesk({ ...withPeers, signedIn: false });
  const unsigned = await fetch(`http://${desk.host}/api/settings/peers`, { headers: { host: desk.host } });
  expect(unsigned.status).toBe(401);
  expectSecurityHeaders(unsigned);
  desk.stop();

  // No permissions file is set, so the setting is not found.
  desk = startDesk(withPeers);
  const notFound = await desk.api("/api/settings/peers");
  expect(notFound.status).toBe(404);
  expectSecurityHeaders(notFound);
  const badBody = await desk.api("/api/threads/nope/peers", {});
  expect(badBody.status).toBe(404);
  expectSecurityHeaders(badBody);
});

test("the live socket's refusals carry them", async () => {
  desk = startDesk({ signedIn: false });
  const unsigned = await fetch(`http://${desk.host}/api/live`, { headers: { host: desk.host } });
  expect(unsigned.status).toBe(401);
  expectSecurityHeaders(unsigned);
  desk.stop();

  desk = startDesk();
  const notAnUpgrade = await desk.api("/api/live");
  expect(notAnUpgrade.status).toBe(400);
  expectSecurityHeaders(notAnUpgrade);
});

test("in a real desk, an unknown path carries them, signed in or not", async () => {
  const port = freePort();
  const { proc, setupUrl } = await startRealDesk(["--port", String(port)], env);
  try {
    const signedIn = await signIn(setupUrl);
    const unknown = await fetch(`http://127.0.0.1:${port}/nothing-here`, { headers: signedIn });
    expect(unknown.status).toBe(404);
    expectSecurityHeaders(unknown);
    const unsigned = await fetch(`http://127.0.0.1:${port}/nothing-here`);
    expect(unsigned.status).toBe(401);
    expectSecurityHeaders(unsigned);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("in a real desk, the start-up wait carries them", async () => {
  // A model API that never answers keeps the check waiting, so desk says it is starting.
  const silentApi = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  const port = freePort();
  const { DESK_LLM, ...realModel } = env;
  const slowEnv = { ...realModel, DESK_HOME: join(base, "slow"), ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${silentApi.port}` };
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, mainPath, "--port", String(port)], { env: slowEnv, stdout: "ignore" });
  try {
    let link: Response | null = null;
    while (link === null && proc.exitCode === null) {
      link = await fetch(`http://127.0.0.1:${port}/setup?code=x`, { redirect: "manual" }).catch(() => null);
      await Bun.sleep(20);
    }
    expect(link?.status).toBe(503);
    expectSecurityHeaders(link!);
    const other = await fetch(`http://127.0.0.1:${port}/api/threads`);
    expectSecurityHeaders(other);
  } finally {
    proc.kill();
    await proc.exited;
    silentApi.stop(true);
  }
}, 20_000);

test("isFramed is true only when the window isn't its own top", () => {
  const self = {} as Window["self"];
  expect(isFramed({ self, top: self })).toBe(false);
  expect(isFramed({ self, top: {} as Window["self"] })).toBe(true);
});

test("a framed page says so and starts nothing", async () => {
  const root = { textContent: "" };
  const self = {};
  const globals = globalThis as any;
  // No `location` or WebSocket here: starting the socket or React would throw.
  Object.assign(globals, { window: { self, top: {} }, document: { getElementById: () => root } });
  try {
    await import("../../src/web/main.tsx");
  } finally {
    delete globals.window;
    delete globals.document;
  }
  expect(root.textContent).toBe("desk can't be shown inside another page.");
});

test("the page carries a policy that allows no inline script or style attribute, and the real page has none", async () => {
  const html = await Bun.file(join(import.meta.dir, "../../src/web/index.html")).text();
  const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? "";
  const directives = policy.split("; ");
  expect(directives).toContain("default-src 'self'");
  expect(directives).toContain("script-src 'self'");
  expect(directives).toContain("style-src 'self'");
  expect(directives).toContain("object-src 'none'");
  // The one loosening, for xterm.js's style elements (#4445): style attributes
  // fall back to style-src 'self', and nothing else may say unsafe.
  expect(directives).toContain("style-src-elem 'self' 'unsafe-inline'");
  expect(policy).not.toContain("style-src-attr");
  expect(policy.replace("style-src-elem 'self' 'unsafe-inline'", "")).not.toContain("unsafe");
  // The policy would block these, so the page must not use them.
  expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
  expect(html).not.toMatch(/<style|\sstyle=/);

  const port = freePort();
  const { proc } = await startRealDesk(["--port", String(port)], env);
  try {
    const served = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    expect(served).toContain(policy);
    expect(served).not.toMatch(/<script(?![^>]*\ssrc=)/);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);
