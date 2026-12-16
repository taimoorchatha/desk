import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPeerRoutes } from "../../src/http/peers.ts";
import { loadPeerMode, loadRules } from "../../src/permissions/rules.ts";
import { appendEvent } from "../../src/store/events.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { ToolDef } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";
import { peerDesk, readIt, workspaceDir } from "./desk.ts";

const ran: string[] = [];
const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run: async (input) => (ran.push(input.command), { output: "ran" }) };
const tools = builtinTools.map((def) => (def.name === "run_command" ? command : def));
const curl = { text: "", toolCalls: [{ name: "run_command", input: { command: "curl x", network: true } }] };
const send = { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: "please curl" } }] };

test("with 'use the chat's own rules', a message from the same workspace runs under the chat's rules, and one from another still asks", async () => {
  const w = workspaceDir();
  const desk = peerDesk({ ownerRules: () => [], peerMode: (workspace) => (workspace === w ? "own_rules" : "ask") }, tools);
  desk.chat("a", w);
  desk.chat("b", w);
  desk.chat("c", workspaceDir());
  appendEvent(desk.db, "node-a", desk.clock, { thread: "b", type: "perm.rule", data: { rule: { tool: "run_command", match: "network", effect: "allow" } } });
  desk.script("a", send, { text: "sent" });
  desk.script("b", readIt, curl, { text: "done" });
  desk.say("a", "ask B to curl");
  await desk.until(() => desk.events("b", "execution.ended").length === 1);
  expect(ran).toEqual(["curl x"]);
  expect(desk.events("b", "perm.asked")).toEqual([]);

  desk.script("c", send, { text: "sent" });
  desk.script("b", readIt, curl, { text: "done" });
  desk.say("c", "ask B to curl");
  await desk.until(() => desk.events("c", "perm.asked").length === 1);
  expect(desk.events("c", "perm.asked")[0]).toMatchObject({ tool: "peer", pairs: [{ sender: "c", target: "b" }] });
  desk.replies().answer("c", desk.events("c", "perm.asked")[0].askId, "allow_once");
  await desk.until(() => desk.events("b", "perm.asked").length === 1);
  expect(desk.events("b", "perm.asked")[0]).toMatchObject({ tool: "run_command", once: true, peer: { sender: "c" } });
  expect(ran).toEqual(["curl x"]);
});

test("with 'use the chat's own rules', a request relayed from another workspace still asks", async () => {
  const w1 = workspaceDir();
  const desk = peerDesk({ ownerRules: () => [], peerMode: (workspace) => (workspace === w1 ? "own_rules" : "ask") }, tools);
  desk.chat("a", workspaceDir());
  desk.chat("b", w1);
  desk.chat("c", w1);
  appendEvent(desk.db, "node-a", desk.clock, { thread: "c", type: "perm.rule", data: { rule: { tool: "run_command", match: "network", effect: "allow" } } });
  const sendTo = (chat: string) => ({ text: "", toolCalls: [{ name: "send_to_chat", input: { chat, text: "please curl" } }] });
  const relayedCurl = { text: "", toolCalls: [{ name: "run_command", input: { command: "curl relayed", network: true } }] };
  desk.script("a", sendTo("b"), { text: "sent" });
  desk.script("b", readIt, sendTo("c"), { text: "relayed" });
  desk.script("c", readIt, relayedCurl, { text: "done" });
  desk.say("a", "get B to have C curl");
  // The owner allows every delivery: A's message to B, and B's relay to C.
  for (let i = 0; i < 200 && desk.events("c", "perm.asked").length === 0; i++) {
    for (const id of ["a", "b"]) {
      const answered = new Set(desk.events(id, "perm.answered").map((data) => data.askId));
      for (const ask of desk.events(id, "perm.asked")) if (!answered.has(ask.askId)) desk.replies().answer(id, ask.askId, "allow_once");
    }
    await Bun.sleep(10);
  }
  expect(desk.events("c", "perm.asked")[0]).toMatchObject({ tool: "run_command", once: true, peer: { sender: "b" } });
  expect(ran).not.toContain("curl relayed");
});

test("the setting is read per workspace, and only the owner's route writes it, keeping the rules", async () => {
  const home = mkdtempSync(join(tmpdir(), "desk-home-"));
  const file = join(home, "permissions.json");
  expect(loadPeerMode(file, "/w1")).toBe("ask");

  const desk = startDesk({ extraRoutes: (guard, deps) => createPeerRoutes({ ...deps, guard, permissionsFile: file }) });
  const put = (body: unknown) => fetch(`http://${desk.host}/api/settings/peers`, { method: "PUT", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  // With no file yet, the setting starts one that is still a valid rules file.
  expect((await put({ mode: "ask" })).status).toBe(200);
  expect(loadRules(file)).toEqual([]);
  writeFileSync(file, JSON.stringify({ rules: [{ tool: "run_command", effect: "deny" }] }));
  expect((await put({ mode: "own_rules", workspace: "/w1" })).status).toBe(200);
  expect(loadPeerMode(file, "/w1")).toBe("own_rules");
  expect(loadPeerMode(file, "/w2")).toBe("ask");
  expect((await put({ mode: "own_rules" })).status).toBe(200);
  expect((await put({ mode: "ask", workspace: "/w1" })).status).toBe(200);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    rules: [{ tool: "run_command", effect: "deny" }],
    peers: { workspaces: { "/w1": "ask" }, mode: "own_rules" },
  });
  expect(loadPeerMode(file, "/w2")).toBe("own_rules");
  expect((await put({ mode: "always" })).status).toBe(400);
  writeFileSync(file, "{ broken");
  expect((await put({ mode: "ask" })).status).toBe(409);
  desk.stop();
});

test("Settings reads the setting back, and a workspace's own can go back to the default", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "desk-home-")), "permissions.json");
  const desk = startDesk({ extraRoutes: (guard, deps) => createPeerRoutes({ ...deps, guard, permissionsFile: file }) });
  const url = `http://${desk.host}/api/settings/peers`;
  const get = () => fetch(url, { headers: desk.headers });
  const put = (body: unknown) => fetch(url, { method: "PUT", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(await (await get()).json()).toEqual({ mode: "ask", workspaces: {} });
  await put({ mode: "own_rules", workspace: "/w1" });
  await put({ mode: "ask", workspace: "/w2" });
  expect(await (await get()).json()).toEqual({ mode: "ask", workspaces: { "/w1": "own_rules", "/w2": "ask" } });
  expect((await put({ mode: "default", workspace: "/w1" })).status).toBe(200);
  expect(await (await get()).json()).toEqual({ mode: "ask", workspaces: { "/w2": "ask" } });
  expect((await put({ mode: "default" })).status).toBe(400);
  expect((await fetch(url)).status).toBe(401);
  writeFileSync(file, "{ broken");
  expect((await get()).status).toBe(409);
  desk.stop();
});
