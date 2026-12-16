import { afterEach, expect, test } from "bun:test";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import type { Connection } from "../../src/llm/connection.ts";
import { isFramed } from "../../src/web/framed.ts";
import { startDesk } from "./server.ts";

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
