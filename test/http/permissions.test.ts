import { afterEach, beforeEach, expect, test } from "bun:test";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let thread: string;

beforeEach(async () => {
  desk = startDesk();
  const res = await desk.api("/api/threads", {});
  thread = ((await res.json()) as { id: string }).id;
});

afterEach(() => {
  desk.stop();
});

const answer = (askId: string, body: unknown, id = thread) => desk.api(`/api/threads/${id}/permissions/${askId}`, body);

test("an answer reaches the reply loop and returns ok", async () => {
  desk.asks["ask-1"] = "answered";
  const res = await answer("ask-1", { decision: "allow_always" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(desk.answers).toEqual([{ thread, askId: "ask-1", decision: "allow_always" }]);
});

test("an unknown ask is 404, and one already answered or ended is 409", async () => {
  expect((await answer("nope", { decision: "deny" })).status).toBe(404);
  desk.asks["ask-2"] = "closed";
  const res = await answer("ask-2", { decision: "allow_once" });
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("Already answered");
});

test("only the owner's three answers are accepted, on a thread that exists", async () => {
  desk.asks["ask-3"] = "answered";
  expect((await answer("ask-3", { decision: "cancelled" })).status).toBe(400);
  expect((await answer("ask-3", {})).status).toBe(400);
  expect((await answer("ask-3", { decision: "deny" }, "no-such-thread")).status).toBe(404);
  expect(desk.answers).toEqual([]);
});

test("the answer route passes the guard like every other", async () => {
  desk.stop();
  desk = startDesk({ signedIn: false });
  desk.asks["ask-4"] = "answered";
  expect((await answer("ask-4", { decision: "deny" }, "t")).status).toBe(401);
  expect(desk.answers).toEqual([]);
});
