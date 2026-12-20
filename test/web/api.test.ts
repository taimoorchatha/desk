// deskFetch adds what desk's guard asks of every request from the page.
import { afterEach, expect, test } from "bun:test";
import { deskFetch } from "../../src/web/api.ts";

const TOKEN = "ab".repeat(32);
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).localStorage;
});

// Signs the page in and records the headers of each request it sends.
function sent(signedIn = true): Headers[] {
  const saved = new Map(signedIn ? [["desk.session", TOKEN]] : []);
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: () => {} };
  const seen: Headers[] = [];
  globalThis.fetch = (async (_path: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    return new Response("{}");
  }) as typeof fetch;
  return seen;
}

test("a DELETE or POST with no body, or a JSON string body, says it is JSON", async () => {
  const seen = sent();
  await deskFetch("/api/browser", { method: "DELETE" });
  await deskFetch("/api/threads/t1/compact", { method: "post" });
  await deskFetch("/api/threads", { method: "POST", body: JSON.stringify({ title: "x" }) });
  expect(seen.map((each) => each.get("content-type"))).toEqual(["application/json", "application/json", "application/json"]);
  expect(seen.every((each) => each.get("x-desk-session") === TOKEN)).toBe(true);
});

test("a GET, a caller's own type, and a non-string body are left as they are", async () => {
  const seen = sent();
  await deskFetch("/api/threads");
  await deskFetch("/api/x", { method: "PUT", headers: { "content-type": "text/plain" }, body: "hi" });
  await deskFetch("/api/upload", { method: "POST", body: new Blob(["bytes"]) });
  expect(seen.map((each) => each.get("content-type"))).toEqual([null, "text/plain", null]);
});

test("a page with no token still says JSON, so desk answers 401, and another site gets neither header", async () => {
  const seen = sent(false);
  await deskFetch("/api/credentials?provider=x", { method: "DELETE" });
  expect(seen[0]!.get("content-type")).toBe("application/json");
  expect(seen[0]!.get("x-desk-session")).toBe(null);
  const signedIn = sent();
  await deskFetch("//elsewhere.example/x", { method: "POST" });
  expect(signedIn[0]!.get("content-type")).toBe(null);
  expect(signedIn[0]!.get("x-desk-session")).toBe(null);
});
