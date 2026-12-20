// Audit 2, HTTP-1: cookies ignore ports, so a page on any other 127.0.0.1
// port can set cookies the browser also sends to desk. Past Bun's 16 KB header
// limit, Bun answers 431 before any route or the guard runs. Bun.serve can't
// raise the limit; SECURITY.md names the lockout and how to get back in. This
// test fails when the limit changes, so SECURITY.md and the Machines notice
// are updated with it.
import { afterAll, expect, test } from "bun:test";
import { startDesk } from "./server.ts";

const desk = startDesk();
afterAll(() => desk.stop());

// 17 cookies of 1 KB, as `document.cookie = "junkN=" + "a".repeat(1000)` on another port would set.
const filler = Array.from({ length: 17 }, (_, i) => `junk${i}=${"a".repeat(1000)}`).join("; ");

test("17 KB of another port's cookies lock the browser out of the page, sign-in links and the live socket", async () => {
  const cookie = `${filler}; ${desk.headers.cookie}`;
  const code = desk.deps.guard.newSetupCode();
  for (const path of ["/api/threads", `/setup?code=${code}`, "/api/live"]) {
    const res = await fetch(`http://${desk.host}${path}`, { headers: { ...desk.headers, cookie } });
    expect(res.status).toBe(431);
  }
  const without = await fetch(`http://${desk.host}/api/threads`, { headers: desk.headers });
  expect(without.status).toBe(200);
});
