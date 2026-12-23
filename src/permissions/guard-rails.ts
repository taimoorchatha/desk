// What Settings → Guard rails shows: each guard rail desk has, whether it
// stands as shipped, and how the owner changes it (docs/principles.md 6).
// This file only reads. The switches themselves are the owner's shell,
// permissions.json and settings.json, none of which a tool or command can
// write, so nothing here can loosen anything. The sandbox's switch is the
// `sandbox` section of permissions.json (sandbox-switch.ts).
import { config } from "../config.ts";
import { sandboxStatus } from "../sandbox/index.ts";
import { readSettings } from "../settings/file.ts";
import type { PermissionRule } from "../types.ts";
import { DEFAULT_LIMITS, loadLimits } from "./limits.ts";
import { loadMemorySwitch } from "./memory.ts";
import { loadSandboxSwitch } from "./sandbox-switch.ts";
import { loadSkillsSwitch } from "./skills-switch.ts";
import { BUILTIN_RULES, type ConnectorSwitches, decide, loadBrowserPorts, loadConnectorSwitches, loadEnvFileSwitches, loadPeerSetting, loadRules, type PeerMode, type PermissionCall } from "./rules.ts";
import { loadTerminalSetting, TERMINAL_DEFAULTS } from "./terminal.ts";

// "fixed" has no switch in v0.1; its detail says why.
export type GuardRailState = "default" | "loosened" | "tightened" | "fixed";

export type GuardRail = {
  id: string;
  title: string;
  state: GuardRailState;
  detail: string; // what holds now
  source: string; // where that comes from: desk's default, the shell, or a file
  howToChange: string;
};

// The yolo section of permissions.json (docs/spec/yolo.md, "The owner's
// settings"). An unset field is at its default.
export type YoloSwitches = {
  available?: boolean;
  network?: boolean;
  capTokens?: number;
  capTurns?: number;
  offAfterClosedMinutes?: number;
  minFreeGB?: number;
  riskCheck?: boolean;
  alwaysAsk?: unknown[];
  inDevCheckout?: boolean;
  newChats?: boolean;
};

// yolo is handed in by the package that reads YOLO's setting, so showing it
// needs no edit to this file. While it is unset, YOLO's rows say "not built".
// peerCheckOff: desk's start-up test of the sign-in peer check failed, so links sign in without it.
export type GuardRailDeps = { permissionsFile: string; settingsFile: string; yolo?: () => YoloSwitches; peerCheckOff?: boolean };

const BUILT_IN = "desk's default";
const SHELL = "in the shell that started desk";

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function sandboxRail(file: string): GuardRail {
  const rail = {
    id: "sandbox",
    title: "The sandbox commands run in",
    howToChange: `Settings → Guard rails, "Run commands in the sandbox" (sandbox.on in ${file}), for programs started after the change; a running agent, browser or local connector restarts under it on its next use. DESK_UNSANDBOXED=1 in the shell that starts desk turns it off for that run, whatever the switch says.`,
  };
  const status = sandboxStatus();
  // Back on, but what started while it was off runs without it until it restarts or ends.
  if ("unsandboxed" in status && status.by === "still-running") {
    const detail = "On for new commands, but programs started while it was off still run with no sandbox, as you, until they restart on their next use or end.";
    return { ...rail, state: "loosened", detail, source: `${file}, sandbox` };
  }
  if ("unsandboxed" in status) {
    const source = status.by === "shell" ? `DESK_UNSANDBOXED=1 ${SHELL}` : `${file}, sandbox`;
    return { ...rail, state: "loosened", detail: "Off: commands run with no sandbox, as you.", source };
  }
  // A switch desk can't read leaves the sandbox on; the row says why.
  const { problem } = loadSandboxSwitch(file);
  const unread = problem ? ` desk can't read its switch, so it stays on: ${problem}` : "";
  if (status.kind === null) return { ...rail, state: "default", detail: `desk found no sandbox on this machine, so it runs no commands.${unread}`, source: BUILT_IN };
  return { ...rail, state: "default", detail: `On (${status.kind}).${unread}`, source: BUILT_IN };
}

function foldersRail(): GuardRail {
  const rail = {
    id: "readable-folders",
    title: "Folders commands can read",
    howToChange: "Start desk with DESK_READABLE set to the folders to add, or DESK_HIDE to the folders to hide, separated by colons.",
  };
  const extra = config.readable;
  const hides = config.hide.length > 0 ? ` DESK_HIDE hides ${config.hide.join(", ")}.` : "";
  if (extra.length > 0) {
    const detail = `Commands can read ${count(extra.length, "extra folder")}: ${extra.join(", ")}.${hides}`;
    return { ...rail, state: "loosened", detail, source: `DESK_READABLE ${SHELL}` };
  }
  if (hides) return { ...rail, state: "tightened", detail: `No extra folders.${hides}`, source: `DESK_HIDE ${SHELL}` };
  return { ...rail, state: "default", detail: "The chat's folder, the toolchain folders and nothing else in your home folder.", source: BUILT_IN };
}

function envFilesRail(file: string, switches: Record<string, boolean>): GuardRail {
  const rail = { id: "env-files", title: ".env files hidden from tools and commands", howToChange: "Settings → .env files, per workspace (readEnvFiles in permissions.json)." };
  const open = Object.keys(switches).filter((workspace) => switches[workspace] === true);
  if (open.length === 0) return { ...rail, state: "default", detail: "Hidden in every workspace.", source: BUILT_IN };
  return { ...rail, state: "loosened", detail: `Readable in ${count(open.length, "workspace")}: ${open.join(", ")}.`, source: `${file}, readEnvFiles` };
}

const NETWORK: PermissionCall = { tool: "run_command", resource: "network" };

// decide is the one matcher. Asking it about a single rule, turned into a
// deny, says whether that rule matches, with no second copy of the glob
// code here that could drift from the real one.
function matches(rule: PermissionRule, call: PermissionCall): boolean {
  return decide([{ ...rule, effect: "deny" }], call) === "deny";
}

// Rules are numbered from 1, in the order the file lists them.
function named(rules: PermissionRule[], rule: PermissionRule): string {
  return `rule ${rules.indexOf(rule) + 1} ${JSON.stringify(rule)}`;
}

function networkRail(file: string, rules: PermissionRule[]): GuardRail {
  const rail = {
    id: "network",
    title: "Network for commands and the browser",
    howToChange: `A rule in permissions.json: {"tool": "run_command", "match": "network", "effect": "allow"} stops the asking, and "deny" refuses. "Always" on a card allows it in one chat, for commands and the agent's browser.`,
  };
  const effect = decide([...BUILTIN_RULES, ...rules], NETWORK);
  const deciding = rules.findLast((rule) => matches(rule, NETWORK));
  const source = deciding ? `${file}, ${named(rules, deciding)}` : BUILT_IN;
  if (effect === "allow") return { ...rail, state: "loosened", detail: "A command gets the network when it asks for it, and the agent's browser opens web pages, with no card.", source };
  if (effect === "deny") return { ...rail, state: "tightened", detail: "A command that asks for the network is refused, and so is the agent's browser opening a web page.", source };
  return { ...rail, state: "default", detail: "A command that asks for the network, or the agent's browser opening a web page, waits for your answer.", source };
}

function browserPortsRail(file: string, ports: number[]): GuardRail {
  const rail = { id: "browser-ports", title: "Local ports the browser can reach", howToChange: "browser.localPorts in permissions.json: at most 10 ports, each from 1024 to 65535, never desk's own." };
  if (ports.length === 0) return { ...rail, state: "default", detail: "None: the agent's browser can't reach anything running on this machine.", source: BUILT_IN };
  const detail = `The agent's browser can reach ${count(ports.length, "port")} on this machine: ${ports.join(", ")}.`;
  return { ...rail, state: "loosened", detail, source: `${file}, browser` };
}

// A row for each connector the owner loosened in permissions.json, and none
// for the rest: they stand as shipped, a remote server on public addresses
// only, a local one with no network and only its own folder to read.
function connectorRails(file: string, switches: Record<string, ConnectorSwitches>): GuardRail[] {
  const rails: GuardRail[] = [];
  for (const [id, loosened] of Object.entries(switches)) {
    const sentences: string[] = [];
    if (loosened.network === true) sentences.push("Its local server has the network, for everything it runs, with no card.");
    if (loosened.readable !== undefined && loosened.readable.length > 0) sentences.push(`Its local server can read ${loosened.readable.join(", ")}.`);
    if (loosened.localAddress === true) sentences.push("It can reach addresses on this machine and on private networks, but never desk's own port.");
    if (sentences.length === 0) continue;
    const howToChange = `connectors.${id} in permissions.json: remove a switch to close it again.`;
    rails.push({ id: `connector-${id}`, title: `The ${id} connector`, state: "loosened", detail: sentences.join(" "), source: `${file}, connectors.${id}`, howToChange });
  }
  return rails;
}

// Tools desk's own rows let run with no card. Every other tool asks first.
const RUNS_UNASKED = new Set(BUILTIN_RULES.filter((rule) => rule.effect === "allow" && rule.match === undefined).map((rule) => rule.tool));

// Judged by what each rule says, not by replaying every possible call. A
// later rule may ask again, and this still says loosened: the safe side
// for a badge.
function askFirstRail(file: string, rules: PermissionRule[]): GuardRail {
  const rail = { id: "ask-first", title: "Tools that ask before they run", howToChange: `Allow rules in permissions.json, such as {"tool": "*", "effect": "allow"}. Remove a rule to ask again.` };
  const overrides = rules.filter((rule) => rule.effect === "allow" && !RUNS_UNASKED.has(rule.tool));
  if (overrides.length === 0) return { ...rail, state: "default", detail: "A tool with no rule of its own asks first.", source: BUILT_IN };
  const list = overrides.map((rule) => named(rules, rule)).join("; ");
  return { ...rail, state: "loosened", detail: `Your rules let these run without asking: ${list}.`, source: file };
}

// On as shipped, matching desk's row for the skill tool; off is a tightening.
function skillsRail(file: string): GuardRail {
  const rail = { id: "skills-unasked", title: "Skills run without asking", howToChange: `Settings → Guard rails, "Skills run without asking" (skills.runWithoutAsking in ${file}). A rule on the skill tool in permissions.json decides it either way.` };
  const { runWithoutAsking, problem } = loadSkillsSwitch(file);
  if (problem) return { ...rail, state: "tightened", detail: `The skill tool asks first, because desk can't read its switch: ${problem}`, source: file };
  if (!runWithoutAsking) return { ...rail, state: "tightened", detail: "Off: the skill tool asks before it loads a skill, as a tool without a row of its own does.", source: `${file}, skills` };
  return { ...rail, state: "default", detail: "On: the skill tool loads a skill's text from the chat's own skill folders with no card. It reads nothing else and runs nothing.", source: BUILT_IN };
}

function approvalsRail(file: string, rules: PermissionRule[]): GuardRail {
  const rail = {
    id: "approvals",
    title: "Approval cards",
    howToChange: `Ask and deny rules in permissions.json, such as {"tool": "run_command", "match": "git push*", "effect": "ask"}. "Always" on a card allows that exact call, in that chat only.`,
  };
  const stricter = rules.filter((rule) => rule.effect !== "allow");
  if (stricter.length === 0) return { ...rail, state: "default", detail: "A call no rule allows waits for your answer on a card.", source: BUILT_IN };
  const list = stricter.map((rule) => named(rules, rule)).join("; ");
  return { ...rail, state: "tightened", detail: `Your rules ask or refuse where desk would run: ${list}.`, source: file };
}

function peersRail(file: string, setting: { mode: PeerMode; workspaces: Record<string, PeerMode> }): GuardRail {
  const rail = { id: "peer-work", title: "Work requested by another chat", howToChange: `Settings → "Work requested by another chat" (peers in permissions.json).` };
  const own = Object.keys(setting.workspaces).filter((workspace) => setting.workspaces[workspace] === "own_rules");
  const isEverywhere = setting.mode === "own_rules";
  if (!isEverywhere && own.length === 0) return { ...rail, state: "default", detail: "It borrows nothing: anything but a read asks you first.", source: BUILT_IN };
  const where = isEverywhere ? "every workspace without a setting of its own" : `${count(own.length, "workspace")}: ${own.join(", ")}`;
  return { ...rail, state: "loosened", detail: `A chat uses its own rules for a message from its own workspace, in ${where}.`, source: `${file}, peers` };
}

// One row for each folder where chats save memories without asking
// (docs/spec/memory.md, decision 7), or one row saying every save asks.
function memoryRails(file: string): GuardRail[] {
  const howToChange = `Settings → Memory, "Let chats here save memories without asking" on a folder (memory.saveWithoutAsking in permissions.json).`;
  const rail = { id: "memory-saves", title: "Memories chats save", howToChange };
  const { saveWithoutAsking, problem } = loadMemorySwitch(file);
  if (problem) return [{ ...rail, state: "default", detail: `Every save asks you, because desk can't read the memory section: ${problem}`, source: BUILT_IN }];
  if (saveWithoutAsking.length === 0) return [{ ...rail, state: "default", detail: "A memory a chat proposes waits for your answer on a card that shows its exact text.", source: BUILT_IN }];
  const detail = "A memory a chat saves for this folder is kept with no card. It reaches new chats only through recall until you keep it, and a memory for every chat still asks.";
  return saveWithoutAsking.map((folder): GuardRail => ({ id: `memory-saves:${folder}`, title: `Memories chats save in ${folder}`, state: "loosened", detail, source: `${file}, memory.saveWithoutAsking`, howToChange }));
}

// The rows permissions.json decides. A file desk can't read stops every tool
// call (loadRules throws rather than drop a deny), so it gets one row that
// says so, in place of rows that would only guess.
function ownerFileRails(file: string): GuardRail[] {
  try {
    const rules = loadRules(file);
    return [envFilesRail(file, loadEnvFileSwitches(file)), networkRail(file, rules), askFirstRail(file, rules), skillsRail(file), approvalsRail(file, rules), peersRail(file, loadPeerSetting(file)), ...memoryRails(file), browserPortsRail(file, loadBrowserPorts(file)), ...connectorRails(file, loadConnectorSwitches(file))];
  } catch (err) {
    const problem = err instanceof Error ? err.message : String(err);
    const detail = `Tool calls fail until this is fixed: ${problem}`;
    return [{ id: "permissions-file", title: "permissions.json can't be read", state: "tightened", detail, source: file, howToChange: "Fix the file, or restore an earlier version of it." }];
  }
}

// One number the owner can set. Higher is looser, unless looserWhenLower.
type Cap = { label: string; now: number; standard: number; looserWhenLower?: true };

function capsRail(rail: { id: string; title: string; howToChange: string }, caps: Cap[], source: string): GuardRail {
  const shown = caps.map((cap) => (cap.now === cap.standard ? `${cap.label}: ${cap.now}` : `${cap.label}: ${cap.now} (desk's default is ${cap.standard})`));
  const detail = `${shown.join("; ")}.`;
  const changed = caps.filter((cap) => cap.now !== cap.standard);
  if (changed.length === 0) return { ...rail, state: "default", detail, source: BUILT_IN };
  const isLooser = (cap: Cap) => (cap.looserWhenLower ? cap.now < cap.standard : cap.now > cap.standard);
  return { ...rail, state: changed.some(isLooser) ? "loosened" : "tightened", detail, source };
}

function limitRails(file: string): GuardRail[] {
  const { limits, problem } = loadLimits(file);
  const standard = DEFAULT_LIMITS;
  const source = `${file}, limits`;
  const peers = { id: "peer-limits", title: "Limits on chats messaging chats", howToChange: "limits.peers in permissions.json: maxWaiting, maxHops and maxPerOrigin." };
  const steps = { id: "reply-steps", title: "Steps in one reply", howToChange: "limits.replySteps in permissions.json." };
  const branches = { id: "branch-limits", title: "Limits on branches and side questions", howToChange: "limits.branches.maxDepth, limits.btw.maxAtOnce and limits.btw.maxSteps in permissions.json." };
  const peerCaps = [
    { label: "messages waiting in one chat", now: limits.peers.maxWaiting, standard: standard.peers.maxWaiting },
    { label: "messages in a chain of chats", now: limits.peers.maxHops, standard: standard.peers.maxHops },
    { label: "messages one task sends", now: limits.peers.maxPerOrigin, standard: standard.peers.maxPerOrigin },
  ];
  const branchCaps = [
    { label: "forks between a branch and its root", now: limits.branches.maxDepth, standard: standard.branches.maxDepth },
    { label: "side questions answered at once", now: limits.btw.maxAtOnce, standard: standard.btw.maxAtOnce },
    { label: "steps in a side question", now: limits.btw.maxSteps, standard: standard.btw.maxSteps },
  ];
  const stepCaps = [{ label: "steps", now: limits.replySteps, standard: standard.replySteps }];
  const children = { id: "child-limits", title: "Limits on chats under chats", howToChange: "limits.children in permissions.json: maxDepth, maxPerChat, maxLive, budgetTokens, autoContinuesPerHour and triageTokens." };
  const childCaps = [
    { label: "levels of chats under a top-level chat", now: limits.children.maxDepth, standard: standard.children.maxDepth },
    { label: "chats one chat's model starts that aren't archived", now: limits.children.maxPerChat, standard: standard.children.maxPerChat },
    { label: "chats models started running at once in one family", now: limits.children.maxLive, standard: standard.children.maxLive },
    { label: "tokens for each chat a model starts", now: limits.children.budgetTokens, standard: standard.children.budgetTokens },
    { label: "automatic continues per chat per hour", now: limits.children.autoContinuesPerHour, standard: standard.children.autoContinuesPerHour },
    { label: "tokens one triage call reads and writes", now: limits.children.triageTokens, standard: standard.children.triageTokens },
  ];
  const rails = [capsRail(peers, peerCaps, source), capsRail(steps, stepCaps, source), capsRail(branches, branchCaps, source), capsRail(children, childCaps, source)];
  if (!problem) return rails;
  // The defaults are in force; each row says why the owner's numbers aren't.
  return rails.map((rail) => ({ ...rail, detail: `${rail.detail} Your limits aren't in use: ${problem}` }));
}

// yolo.md's defaults: the tokens a session may spend, the turns an agent
// chat's session may take, the minutes YOLO outlasts its closed chat, and
// the free disk it needs.
const YOLO_STANDARD = { capTokens: 2_000_000, capTurns: 200, offAfterClosedMinutes: 10, minFreeGB: 2 };
const YOLO = { id: "yolo", title: "YOLO, per chat", howToChange: "The chat's Permissions picker turns it on for that chat. yolo.newChats: true in permissions.json (Settings → Guard rails) starts every new chat in it. yolo.available: false takes it away everywhere; yolo.network: false takes away YOLO + network." };
const YOLO_RISK = { id: "yolo-risk-check", title: "YOLO's risk check", howToChange: "yolo.riskCheck: false in permissions.json turns it off." };
const YOLO_CAPS = { id: "yolo-caps", title: "YOLO's spending cap, grace period and low-disk stop", howToChange: "yolo.capTokens, yolo.capTurns, yolo.offAfterClosedMinutes and yolo.minFreeGB in permissions.json." };
const YOLO_ASKS = { id: "yolo-always-ask", title: "Calls that still ask under YOLO", howToChange: "yolo.alwaysAsk in permissions.json, a list of rules." };
const YOLO_DEV = { id: "yolo-dev-checkout", title: "YOLO in desk's own source, in dev mode", howToChange: "Settings → Guard rails, under YOLO (yolo.inDevCheckout in permissions.json)." };

function yoloRails(file: string, load: (() => YoloSwitches) | undefined): GuardRail[] {
  const notBuilt = { state: "default" as const, detail: "Not built yet: no chat can turn YOLO on.", source: BUILT_IN };
  if (!load) return [YOLO, YOLO_RISK, YOLO_CAPS, YOLO_ASKS, YOLO_DEV].map((rail) => ({ ...rail, ...notBuilt }));
  let yolo: YoloSwitches;
  try {
    yolo = load();
  } catch {
    // The file can't be read, and its own row already says nothing runs.
    return [];
  }
  const source = `${file}, yolo`;
  const asks = yolo.alwaysAsk?.length ?? 0;
  let perChat: GuardRail = { ...YOLO, state: "default", detail: "Off until you turn it on in a chat. While it's on, that chat's badge says so.", source: BUILT_IN };
  if (yolo.newChats === true) perChat = { ...YOLO, state: "loosened", detail: "Every chat you start begins in YOLO + network, pinned, where YOLO may run. That chat's badge says so.", source };
  if (yolo.network === false) perChat = { ...YOLO, state: "tightened", detail: "YOLO + network isn't offered.", source };
  if (yolo.available === false) perChat = { ...YOLO, state: "tightened", detail: "Off for every chat.", source };
  let risk: GuardRail = { ...YOLO_RISK, state: "default", detail: "On: under YOLO, a risky command still asks.", source: BUILT_IN };
  if (yolo.riskCheck === false) risk = { ...YOLO_RISK, state: "loosened", detail: "Off: under YOLO, a risky command runs with no card.", source };
  const caps = capsRail(YOLO_CAPS, [
    { label: "tokens a session may spend", now: yolo.capTokens ?? YOLO_STANDARD.capTokens, standard: YOLO_STANDARD.capTokens },
    { label: "turns an agent chat's session may take", now: yolo.capTurns ?? YOLO_STANDARD.capTurns, standard: YOLO_STANDARD.capTurns },
    { label: "minutes YOLO outlasts its closed chat", now: yolo.offAfterClosedMinutes ?? YOLO_STANDARD.offAfterClosedMinutes, standard: YOLO_STANDARD.offAfterClosedMinutes },
    { label: "GB of free disk YOLO needs", now: yolo.minFreeGB ?? YOLO_STANDARD.minFreeGB, standard: YOLO_STANDARD.minFreeGB, looserWhenLower: true },
  ], source);
  let stillAsk: GuardRail = { ...YOLO_ASKS, state: "default", detail: "None of your own; desk's always-ask list still applies.", source: BUILT_IN };
  if (asks > 0) stillAsk = { ...YOLO_ASKS, state: "tightened", detail: `${count(asks, "rule")} of yours still asking under YOLO.`, source };
  let dev: GuardRail = { ...YOLO_DEV, state: "default", detail: "Refused.", source: BUILT_IN };
  if (yolo.inDevCheckout === true) dev = { ...YOLO_DEV, state: "loosened", detail: "Allowed: in dev mode, a YOLO chat can edit the code desk is running.", source };
  return [perChat, risk, caps, stillAsk, dev];
}

// Loosened while on, whatever else the section says: a terminal is a shell
// outside the sandbox. The caps and the dev-mode switch are shown beside it.
function terminalRail(file: string): GuardRail {
  const rail = { id: "terminal", title: "Terminal: a shell outside the sandbox", howToChange: "Settings → Terminal turns it on or off (terminal in permissions.json)." };
  const { setting, problem } = loadTerminalSetting(file);
  if (problem) return { ...rail, state: "default", detail: `Off, because desk can't read its settings: ${problem}`, source: BUILT_IN };
  const source = `${file}, terminal`;
  // Only capsRail's wording is used: the switch, not the caps, sets the state.
  const caps = capsRail(rail, [
    { label: "terminals at once", now: setting.maxRunning, standard: TERMINAL_DEFAULTS.maxRunning },
    { label: "KB of scrollback each", now: setting.scrollbackKB, standard: TERMINAL_DEFAULTS.scrollbackKB },
  ], source).detail;
  if (!setting.on) return { ...rail, state: "default", detail: `Off: no terminal can open. ${caps}`, source: BUILT_IN };
  const devMode = setting.inDevMode ? "Allowed in dev mode too." : "Refused in dev mode.";
  const detail = `On: your signed-in browser can open your login shell, as you, outside the sandbox. ${devMode} ${caps}`;
  return { ...rail, state: "loosened", detail, source };
}

// One row for each agent the owner lets run its tools without asking: no
// rules, cards, risk check or cap for it (docs/spec/acp.md, decision 4).
// Read from settings.json as the agents package reads it, without its schema.
function agentTrustRails(settingsFile: string): GuardRail[] {
  const agents = readSettings(settingsFile).settings.agents;
  if (typeof agents !== "object" || agents === null) return [];
  const isTrusted = (setting: unknown) => typeof setting === "object" && setting !== null && "trustTools" in setting && setting.trustTools === true;
  const trusted = Object.entries(agents).filter(([, setting]) => isTrusted(setting));
  return trusted.map(([id]): GuardRail => ({
    id: `agent-trust:${id}`,
    title: `The ${id} agent runs its tools without asking`,
    state: "loosened",
    detail: "desk answers each of its asks \"allow once\", without your rules, cards, YOLO's risk check or its cap. Its calls still show in the chat and run in the sandbox.",
    source: `${settingsFile}, agents.${id}.trustTools`,
    howToChange: `Settings → Agents, "runs its tools without asking" on that agent (agents.${id}.trustTools in settings.json).`,
  }));
}

// Its switch lasts for one setup and lives in that setup, not in a file.
const REMOTE_SETUP: GuardRail = {
  id: "remote-setup",
  title: "Remote setup steps",
  state: "default",
  detail: "Each step waits for your click. This page doesn't follow a setup you told to run on: that setup shows its own badge.",
  source: BUILT_IN,
  howToChange: `"Run the remaining steps without asking", in the setup itself, for that setup only.`,
};

function turnedOffRail(settingsFile: string): GuardRail {
  const rail = { id: "turned-off", title: "Tools and packages turned off", howToChange: "Settings → Tools or Turn packages off, or disabledTools and disabledPackages in settings.json." };
  const settings = readSettings(settingsFile).settings;
  const tools = Array.isArray(settings.disabledTools) ? settings.disabledTools.length : 0;
  const packages = Array.isArray(settings.disabledPackages) ? settings.disabledPackages.length : 0;
  if (tools + packages === 0) return { ...rail, state: "default", detail: "None.", source: BUILT_IN };
  return { ...rail, state: "tightened", detail: `${count(tools, "tool")} and ${count(packages, "package")} are off.`, source: settingsFile };
}

// Shown only while the check is off, so "Who counts as you" below is never
// the only thing Settings says about it.
const PEER_CHECK_OFF: GuardRail = {
  id: "peer-check-off",
  title: "Sign-in program check",
  state: "loosened",
  detail: "Off on this machine: desk's start-up test couldn't see which program holds a connection, so a sign-in link signs in without checking which program opened it, the page's sign-in button opens no window, and desk doesn't open its link in a browser itself. `desk link` works as before.",
  source: "desk's start-up test",
  howToChange: "No switch. Fix what desk printed at start-up, then restart desk.",
};

// No switch in v0.1 (docs/spec/v0.1-plan.md, decision 6). Each says who the
// owner is or keeps desk's own files whole, so loosening it would let
// something else loosen everything above.
const FIXED = [
  { id: "fixed-identity", title: "Who counts as you", detail: "The Host, Origin and session checks on every request, the check of which program opened a sign-in link (unless desk's start-up test of it failed, which the \"Sign-in program check\" row then says), localhost refused, sessions that end after 30 days, and the sign-in rate limits. They decide who the owner is, so loosening them would let someone else loosen everything here." },
  { id: "fixed-protected-files", title: "Protected files", detail: "Tools and commands can't write git's control files, desk's guard-rail files, permissions.json or ~/.desk. Only turning the sandbox off lifts this, and only for commands: DESK_UNSANDBOXED=1, or its switch above." },
  { id: "fixed-workspace-folders", title: "Folders a chat can't work in", detail: `/, your home folder and ~/.desk are refused. A chat that asks to change its folder asks every time, with no "Always"; you can deny the tool, or move the chat yourself.` },
  { id: "fixed-credential-fields", title: "Typing into credential fields", detail: "The agent's browser never types into a password, one-time-code or payment field, and asks before it types into any other field that looks like a credential, even under YOLO." },
  { id: "fixed-ssh", title: "SSH to your other machines", detail: "Host keys are always checked, and desk's ssh never forwards your agent or X11 and refuses forwards set in your ssh config. Your own ssh does anything else." },
  { id: "fixed-headers", title: "Security headers", detail: "Every answer from desk's routes carries the no-framing header, nosniff and no-store, refusals included. The page itself holds no data and is served without them, so it refuses to run inside a frame, so another page can't show desk under a click of its own, and it carries a Content-Security-Policy in a tag: scripts, styles, images and connections only from desk's own address, no plugins, no forms. One exception, until xterm.js fixes it: style elements written inside the page are allowed, because the terminal's renderer draws its colours with them; style attributes and scripts stay locked. In dev mode a script edit reloads the whole page instead of swapping in place, because Bun's hot reload loads updates from an address the policy blocks, and Bun's own inline script, which tells its dev server a tab is hidden, is blocked." },
  { id: "fixed-linked-folder", title: "A chat folder that became a link", detail: "Refused, because a link can point anywhere. Move the chat to the real folder instead." },
  { id: "fixed-yolo-sandbox", title: "YOLO without the sandbox", detail: "Never offered: the sandbox is the only thing between YOLO and the rest of this machine." },
  { id: "fixed-dev-environment", title: "Dev mode's environment", detail: "bun run dev starts desk with an allow-list of environment variables, so a secret exported in your shell can't reach a command." },
];

export function guardRailState(deps: GuardRailDeps): GuardRail[] {
  const file = deps.permissionsFile;
  const fixed = FIXED.map((rail): GuardRail => ({ ...rail, state: "fixed", source: BUILT_IN, howToChange: "No switch in v0.1." }));
  return [
    sandboxRail(file),
    foldersRail(),
    ...ownerFileRails(file),
    ...limitRails(file),
    ...yoloRails(file, deps.yolo),
    ...agentTrustRails(deps.settingsFile),
    terminalRail(file),
    REMOTE_SETUP,
    turnedOffRail(deps.settingsFile),
    ...(deps.peerCheckOff ? [PEER_CHECK_OFF] : []),
    ...fixed,
  ];
}
