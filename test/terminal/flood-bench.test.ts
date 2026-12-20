// The flood bench's own plumbing: a dead terminal page must end the run,
// not leave the chat replying forever (found by review of TMM).
import { afterEach, expect, test } from "bun:test";
import { measureChat, readLines } from "./flood.bench.ts";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

test("a page killed by a signal ends line() with an error", async () => {
  const page = Bun.spawn(["sh", "-c", "kill -9 $$"], { stdout: "pipe" });
  stops.push(() => page.kill());
  await expect(readLines(page).line("done")).rejects.toThrow('exited without a "done" line');
});

test("a page that prints its line before exiting still delivers it", async () => {
  const page = Bun.spawn(["sh", "-c", `echo '{"type":"done","at":1}'`], { stdout: "pipe" });
  expect((await readLines(page).line("done")).at).toBe(1);
});

// A chat server that answers every message with a finished reply.
function fakeChatServer() {
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/live") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
      if (pathname === "/bench/stats") return Response.json({ delay: { n: 1, p50: 1, p99: 1, max: 1 } });
      if (pathname === "/api/threads") return Response.json({ id: "t1" });
      setTimeout(() => server.publish("all", '{"type":"execution.ended"}'), 5);
      return Response.json({});
    },
    websocket: { open(ws) { ws.subscribe("all"); }, message() {} },
  });
  stops.push(() => server.stop(true));
  const desks = { chat: { host: `localhost:${server.port}`, headers: {} }, term: { host: "", headers: {} } };
  return desks;
}

test("measureChat ends with the error when the flood's page dies", async () => {
  const ends = new Promise<{ at: number }>((_, reject) => setTimeout(() => reject(new Error("page died")), 100));
  const run = measureChat(fakeChatServer(), 1, { from: 0, ends });
  await expect(run).rejects.toThrow("page died");
});

test("measureChat still ends normally when the flood finishes", async () => {
  const ends = new Promise<{ at: number }>((resolve) => setTimeout(() => resolve({ at: Date.now() }), 100));
  const phase = await measureChat(fakeChatServer(), 1, { from: 0, ends });
  expect(phase.replies).toBeGreaterThan(0);
});
