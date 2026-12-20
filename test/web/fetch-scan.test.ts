// Every browser request to desk goes through src/web/api.ts or socket.ts, so a
// header the server starts to require (sign-in's second token) is added in one
// place and reaches every page, including packages written before it.
import { afterEach, expect, test } from "bun:test";
import { Glob } from "bun";
import { deskFetch } from "../../src/web/api.ts";

// The terminal package opens its own socket per terminal (docs/spec/terminal.md,
// decision 3), with the page token in ?s= as socket.ts does.
const ALLOWED = ["src/web/api.ts", "src/web/socket.ts", "src/web/packages/terminal/socket.ts"];

test("no web file but api.ts and socket.ts calls fetch or opens a WebSocket", async () => {
  const offenders: string[] = [];
  for await (const path of new Glob("src/web/**/*.{ts,tsx}").scan(".")) {
    if (ALLOWED.includes(path)) continue;
    const source = await Bun.file(path).text();
    source.split("\n").forEach((line, i) => {
      if (/\bfetch\(|new WebSocket\(/.test(line)) offenders.push(`${path}:${i + 1}`);
    });
  }
  expect(offenders).toEqual([]);
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("deskFetch passes the path and init through to fetch", async () => {
  const calls: unknown[][] = [];
  globalThis.fetch = (async (...args: unknown[]) => {
    calls.push(args);
    return new Response("ok");
  }) as typeof fetch;
  const init = { method: "POST", body: "{}" };
  const res = await deskFetch("/api/x", init);
  expect(await res.text()).toBe("ok");
  const [path, sent] = calls[0] as [string, RequestInit];
  expect([path, sent.method, sent.body]).toEqual(["/api/x", "POST", "{}"]);
  expect(new Headers(sent.headers).get("content-type")).toBe("application/json");
});
