// YOLO in the rules: what it stops asking about, what still asks or is
// refused, and when a chat's YOLO isn't used at all (docs/spec/yolo.md).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { config } from "../../src/config.ts";
import type { ReplyDeps } from "../../src/loop/reply.ts";
import { guardRailState } from "../../src/permissions/guard-rails.ts";
import { alwaysRule, check, devCheckoutProblem, loadRules, loadYoloSetting, type PeerMode, YOLO_DEFAULTS } from "../../src/permissions/rules.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { appendEvent } from "../../src/store/events.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { PermissionRule, PermMode, ToolDef } from "../../src/types.ts";
import { peerDesk, readIt, workspaceDir } from "../peers/desk.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const ws = workspaceDir();
const checkout = resolve(import.meta.dir, "../..");
const saved = { home: config.home, dev: config.dev, unsandboxed: config.unsandboxed };
const ran: string[] = [];
beforeEach(() => {
  ran.length = 0;
  // A fake home: YOLO reads the free space on desk's data folder.
  Object.assign(config, { home: realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-home-"))), dev: false, unsandboxed: false });
});
afterEach(() => void Object.assign(config, saved));

type Row = { tool: string; match?: string };
const decided = (owner: PermissionRule[], mode: PermMode, tool: string, input: unknown, alwaysAsk: Row[] = [], thread: PermissionRule[] = []) =>
  check(owner, thread, tool, input, ws, { mode, alwaysAsk }).effect;
const curl = { command: "curl x", network: true };
const push = { command: "git push origin main" };

test("an owner deny still refuses under both modes, whatever the thread's rules say", () => {
  const owner: PermissionRule[] = [{ tool: "run_command", match: "rm -rf*", effect: "deny" }];
  const always = [alwaysRule({ tool: "run_command", resource: "rm -rf x" })];
  for (const mode of ["yolo", "yolo_network"] as const) {
    expect(decided(owner, mode, "run_command", { command: "rm -rf x" }, [], always)).toBe("deny");
  }
});

test("the owner's ask rules on the workspace tools ask by default and are set aside under YOLO", () => {
  const owner: PermissionRule[] = [{ tool: "run_command", effect: "ask" }, { tool: "write_file", match: "docs/*", effect: "ask" }];
  expect(decided(owner, "default", "run_command", { command: "ls" })).toBe("ask");
  expect(decided(owner, "yolo", "run_command", { command: "ls" })).toBe("allow");
  expect(decided(owner, "default", "write_file", { path: "docs/a.md" })).toBe("ask");
  expect(decided(owner, "yolo", "write_file", { path: "docs/a.md" })).toBe("allow");
});

test("a yolo.alwaysAsk row still asks under YOLO, until the owner answers Always for that exact call", () => {
  const rows = [{ tool: "run_command", match: "git push*" }];
  expect(decided([], "yolo", "run_command", push, rows)).toBe("ask");
  expect(decided([], "yolo", "run_command", { command: "git status" }, rows)).toBe("allow");
  // The rows are YOLO's: a chat that asks as usual is decided as before.
  expect(decided([], "default", "run_command", push, rows)).toBe("allow");
  const always = [alwaysRule({ tool: "run_command", resource: push.command })];
  expect(decided([], "yolo", "run_command", push, rows, always)).toBe("allow");
  expect(decided([], "yolo", "run_command", { command: "git push -f" }, rows, always)).toBe("ask");
});

test("network asks under YOLO, runs under YOLO + network, and a deny on network still refuses", () => {
  // YOLO's own run_command row has no match, so it would swallow "network".
  expect(check([], [], "run_command", curl, ws, { mode: "yolo", alwaysAsk: [] })).toEqual({ effect: "ask", summary: "curl x", asks: ["network"] });
  expect(decided([], "yolo_network", "run_command", curl)).toBe("allow");
  const deny: PermissionRule[] = [{ tool: "run_command", match: "network", effect: "deny" }];
  expect(decided(deny, "yolo_network", "run_command", curl)).toBe("deny");
  const always = [alwaysRule({ tool: "run_command", resource: "network" })];
  expect(decided([], "yolo", "run_command", curl, [], always)).toBe("allow");
});

test("a tool outside the six workspace tools is decided as in any chat", () => {
  expect(decided([], "yolo_network", "browser", {})).toBe("ask");
  expect(decided([{ tool: "browser", effect: "deny" }], "yolo_network", "browser", {})).toBe("deny");
  expect(decided([{ tool: "browser", effect: "allow" }], "yolo", "browser", {})).toBe("allow");
});

test("the yolo section loads over desk's defaults, and a broken one stops every call", () => {
  const file = join(config.home, "permissions.json");
  expect(loadYoloSetting(file)).toEqual(YOLO_DEFAULTS);
  const yolo = () => loadYoloSetting(file);
  const caps = () => guardRailState({ permissionsFile: file, settingsFile: join(config.home, "settings.json"), yolo }).find((rail) => rail.id === "yolo-caps")!;
  expect(caps().state).toBe("default");

  const rows = [{ tool: "run_command", match: "git push*" }];
  writeFileSync(file, JSON.stringify({ rules: [], yolo: { capTokens: 30000, network: false, alwaysAsk: rows } }));
  expect(loadYoloSetting(file)).toEqual({ ...YOLO_DEFAULTS, capTokens: 30000, network: false, alwaysAsk: rows });
  expect(caps().state).toBe("tightened");

  for (const broken of [{ alwaysask: rows }, { capTokens: "lots" }, { alwaysAsk: [{ tool: "run_command", effect: "allow" }] }]) {
    writeFileSync(file, JSON.stringify({ rules: [], yolo: broken }));
    expect(yolo).toThrow("not a valid rules file");
    expect(() => loadRules(file)).toThrow("not a valid rules file");
  }
});

test("desk's own checkout is refused in dev mode only: the folder, one inside it, one that holds it", () => {
  expect(devCheckoutProblem(checkout)).toBeUndefined();
  config.dev = true;
  for (const folder of [checkout, join(checkout, "src", "web"), dirname(checkout)]) {
    expect(devCheckoutProblem(folder)).toBe("YOLO isn't offered in desk's own source while dev mode restarts on edits");
  }
  expect(devCheckoutProblem(ws)).toBeUndefined();
});

test("yolo.inDevCheckout is off when the file says nothing, and lifts the dev-checkout refusal when the owner sets it", () => {
  const file = join(config.home, "permissions.json");
  expect(loadYoloSetting(file).inDevCheckout).toBe(false);
  expect(YOLO_DEFAULTS.inDevCheckout).toBe(false);
  writeFileSync(file, JSON.stringify({ rules: [], yolo: { inDevCheckout: true } }));
  expect(loadYoloSetting(file).inDevCheckout).toBe(true);
  writeFileSync(file, JSON.stringify({ rules: [], yolo: { inDevCheckout: "yes" } }));
  expect(() => loadYoloSetting(file)).toThrow("not a valid rules file");

  config.dev = true;
  expect(devCheckoutProblem(checkout, false)).toContain("own source");
  expect(devCheckoutProblem(checkout, true)).toBeUndefined();
});

// Stands in for run_command, so nothing is spawned.
const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run: async (input) => (ran.push(input.command), { output: "ran" }) };
const tools = builtinTools.map((def) => (def.name === "run_command" ? command : def));
// As desk runs it: under YOLO a step with no snapshot to rewind to asks.
const checkpoint = async () => "commit-1";
const turn = (input: unknown) => ({ text: "", toolCalls: [{ name: "run_command", input }] });
const setMode = (desk: ReturnType<typeof peerDesk>, thread: string, mode: PermMode) =>
  appendEvent(desk.db, "node-a", desk.clock, { thread, type: "perm.mode_changed", data: { mode, by: "owner", capTokens: 1_000_000 } });

describe.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("in the reply loop", () => {
  // True when a YOLO chat ran `ls` past the owner's ask rule without asking.
  async function runsUnasked(extra: Partial<ReplyDeps> = {}, workspace = workspaceDir()): Promise<boolean> {
    ran.length = 0;
    const desk = peerDesk({ checkpoint, ownerRules: () => [{ tool: "run_command", effect: "ask" }], ...extra }, tools);
    desk.chat("a", workspace);
    setMode(desk, "a", "yolo");
    desk.script("a", turn({ command: "ls" }), { text: "done" });
    desk.say("a", "go");
    await desk.until(() => ran.length + desk.events("a", "perm.asked").length === 1);
    await desk.replies().stop("a");
    return ran.length === 1;
  }

  test("a YOLO chat stops asking, unless the owner turned YOLO off, desk has no sandbox, or it is desk's own source in dev mode", async () => {
    expect(await runsUnasked()).toBe(true);
    expect(await runsUnasked({ yoloSetting: () => ({ ...YOLO_DEFAULTS, available: false }) })).toBe(false);
    expect(await runsUnasked({ yoloSetting: () => ({ ...YOLO_DEFAULTS, alwaysAsk: [{ tool: "run_command", match: "l*" }] }) })).toBe(false);
    config.unsandboxed = true;
    expect(await runsUnasked()).toBe(false);
    config.unsandboxed = false;
    expect(await runsUnasked({}, join(checkout, "src"))).toBe(true);
    config.dev = true;
    expect(await runsUnasked({}, join(checkout, "src"))).toBe(false);
    expect(await runsUnasked()).toBe(true);
    // The owner's switch, and only it, lifts the dev-checkout refusal.
    const allowed = { yoloSetting: () => ({ ...YOLO_DEFAULTS, inDevCheckout: true }) };
    expect(await runsUnasked(allowed, join(checkout, "src"))).toBe(true);
  });

  // Chat B is in YOLO + network. What it runs for the owner needs no card;
  // the same command for chat A's message gets the card this returns.
  async function askedForPeer(peerMode: PeerMode) {
    ran.length = 0;
    const w = workspaceDir();
    const desk = peerDesk({ checkpoint, ownerRules: () => [], peerMode: () => peerMode }, tools);
    desk.chat("a", w);
    desk.chat("b", w);
    setMode(desk, "b", "yolo_network");
    desk.script("b", turn(curl), { text: "done" });
    desk.say("b", "curl");
    await desk.allIdle("b");
    expect(ran).toEqual(["curl x"]);
    expect(desk.events("b", "perm.asked")).toEqual([]);

    desk.script("a", { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: "please curl" } }] }, { text: "sent" });
    desk.script("b", readIt, turn(curl), { text: "done" });
    desk.say("a", "ask B to curl");
    await desk.until(() => desk.events("b", "perm.asked").length === 1);
    expect(ran).toEqual(["curl x"]);
    await desk.replies().stop("b");
    return desk.events("b", "perm.asked")[0];
  }

  test("work another chat asked for never runs under YOLO, under either peer setting", async () => {
    expect(await askedForPeer("ask")).toMatchObject({ tool: "run_command", once: true, peer: { sender: "a" } });
    // "Use the chat's own rules" borrows the chat's rules, not its YOLO.
    const own = await askedForPeer("own_rules");
    expect(own).toMatchObject({ tool: "run_command", asks: ["network"] });
    expect(own.peer).toBeUndefined();
  });
});
