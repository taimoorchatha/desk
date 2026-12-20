// The one /auth/callback (docs/spec/connectors.md decision 7, chatgpt.md
// decision 4): a table of pending sign-ins, each tied to a flow, a state and
// the session that started it, on the real HTTP stack.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Guard } from "../../src/http/guard.ts";
import { createPendingSignIns, type PendingSignIns, pendingSignIns } from "../../src/http/oauth-callback.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let guard: Guard;
let table: PendingSignIns;
let clock: number;
let finished: { flow: string; params: Record<string, string> }[];

beforeEach(() => {
  clock = 1_000_000;
  finished = [];
  desk = startDesk({
    extraRoutes: (given) => {
      guard = given;
      table = createPendingSignIns(given, () => clock);
      return table.routes;
    },
  });
});
afterEach(() => desk.stop());

const sessionHash = () => guard.sessionOf(new Request(`http://${desk.host}/`, { headers: desk.headers }))!.hash;
const begin = (flow: string, state: string, hash = sessionHash()) =>
  table.begin({ flow, state, sessionHash: hash, finish: async (params) => (finished.push({ flow, params: Object.fromEntries(params) }), `/#${flow}`) });
// The browser coming back: a top-level GET with no session and no Origin.
const back = (query: string, host = desk.host) => fetch(`http://${desk.host}/auth/callback?${query}`, { headers: { host }, redirect: "manual" });

test("each flow's state finishes its own sign-in, once, and goes where that flow says", async () => {
  begin("chatgpt", "state-one");
  begin("connector:notion", "state-two");

  const res = await back("state=state-two&code=c");
  expect([res.status, res.headers.get("location"), res.headers.get("referrer-policy"), res.headers.get("set-cookie")]).toEqual([303, "/#connector:notion", "no-referrer", null]);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect((await back("state=state-two&code=c")).status).toBe(400);
  expect((await back("state=state-one")).headers.get("location")).toBe("/#chatgpt");
  expect(finished).toEqual([
    { flow: "connector:notion", params: { state: "state-two", code: "c" } },
    { flow: "chatgpt", params: { state: "state-one" } },
  ]);
});

test("no match, two states or another Host uses nothing up, and the real state still works", async () => {
  begin("chatgpt", "state-one");

  const refused = await back("state=state-onf");
  expect([refused.status, await refused.text()]).toEqual([400, "desk isn't waiting for this sign-in"]);
  expect((await back("state=state-one&state=state-one")).status).toBe(400);
  expect((await back("code=c")).status).toBe(400);
  expect((await back("state=state-one", desk.host.replace("127.0.0.1", "localhost"))).status).toBe(421);
  expect(finished).toEqual([]);
  expect((await back("state=state-one")).status).toBe(303);
});

test("a new start replaces its flow's old one, and at most four wait", async () => {
  begin("connector:notion", "old");
  begin("connector:notion", "new");
  for (const id of ["a", "b", "c", "d"]) begin(`connector:${id}`, `state-${id}`);

  expect((await back("state=old")).status).toBe(400);
  // The oldest, notion's newer state, went when the fourth other flow began.
  expect((await back("state=new")).status).toBe(400);
  for (const id of ["a", "b", "c", "d"]) expect((await back(`state=state-${id}`)).status).toBe(303);
});

test("cancel, ten minutes, or the starting session ending voids a sign-in", async () => {
  begin("chatgpt", "cancelled");
  table.cancel("chatgpt");
  expect((await back("state=cancelled")).status).toBe(400);

  begin("chatgpt", "in-time");
  clock += 10 * 60_000 - 1;
  expect((await back("state=in-time")).status).toBe(303);
  begin("chatgpt", "late");
  clock += 10 * 60_000;
  expect((await back("state=late")).status).toBe(400);
  expect((await back("state=late")).status).toBe(400);

  begin("chatgpt", "gone");
  begin("connector:notion", "other-session", "a-session-that-was-never-made");
  guard.revoke("all");
  expect((await back("state=gone")).status).toBe(400);
  expect((await back("state=other-session")).status).toBe(400);
  expect(finished.map((each) => each.params.state)).toEqual(["in-time"]);
});

test("one desk's guard has one table, which ChatGPT's routes and the connectors' share", () => {
  expect(pendingSignIns(guard)).toBe(pendingSignIns(guard));
  expect(pendingSignIns(guard)).not.toBe(table);
});
