// What Settings → Guard rails reads: each guard rail's state and where it
// comes from. Loosening one must show, and only the owner's shell and files
// can do it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { guardRailState, type YoloSwitches } from "../../src/permissions/guard-rails.ts";

const shell = { unsandboxed: config.unsandboxed, readable: config.readable, hide: config.hide };
let home: string;
let file: string;
let settingsFile: string;
// What a later package hands in once YOLO is built; unset until then.
let yolo: (() => YoloSwitches) | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-rails-"));
  file = join(home, "permissions.json");
  settingsFile = join(home, "settings.json");
  yolo = undefined;
  Object.assign(config, { unsandboxed: false, readable: [], hide: [] });
});
afterEach(() => {
  Object.assign(config, shell);
  rmSync(home, { recursive: true, force: true });
});

const rails = () => guardRailState({ permissionsFile: file, settingsFile, yolo });
const rail = (id: string) => rails().find((row) => row.id === id)!;
const write = (content: unknown) => writeFileSync(file, JSON.stringify(content));
const networkAllow = { tool: "run_command", match: "network", effect: "allow" };

test("with no file and a plain start, every guard rail stands as shipped", () => {
  const ids = ["sandbox", "readable-folders", "env-files", "network", "ask-first", "skills-unasked", "approvals", "peer-work"];
  expect(rails().map((row) => row.id).slice(0, ids.length)).toEqual(ids);
  for (const id of ids) {
    const row = rail(id);
    expect(row).toMatchObject({ state: "default", source: "desk's default" });
    for (const text of [row.title, row.detail, row.howToChange]) expect(text.length).toBeGreaterThan(3);
  }
});

test("a network allow rule reads as loosened, and names the rule that did it", () => {
  write({ rules: [{ tool: "run_command", match: "rm *", effect: "deny" }, networkAllow] });
  expect(rail("network")).toMatchObject({ state: "loosened", source: `${file}, rule 2 ${JSON.stringify(networkAllow)}` });
  // A rule on other commands leaves the network asking.
  write({ rules: [{ tool: "run_command", match: "npm *", effect: "allow" }] });
  expect(rail("network")).toMatchObject({ state: "default", source: "desk's default" });
});

test("the last rule that matches the network decides, as it does for a real call", () => {
  write({ rules: [networkAllow, { tool: "run_command", match: "net*", effect: "deny" }] });
  expect(rail("network").state).toBe("tightened");
  expect(rail("network").source).toContain("rule 2");
  write({ rules: [{ tool: "run_command", match: "net*", effect: "deny" }, { tool: "*", effect: "allow" }] });
  expect(rail("network").state).toBe("loosened");
  expect(rail("network").source).toContain(`rule 2 {"tool":"*","effect":"allow"}`);
});

test("an allow rule for a tool that would ask shows as loosened; one for a tool that already runs doesn't", () => {
  write({ rules: [{ tool: "read_file", effect: "allow" }, { tool: "run_command", match: "ls *", effect: "allow" }] });
  expect(rail("ask-first").state).toBe("default");
  write({ rules: [{ tool: "read_file", effect: "allow" }, { tool: "deploy", effect: "allow" }, { tool: "*", match: "x", effect: "allow" }] });
  const row = rail("ask-first");
  expect(row.state).toBe("loosened");
  expect(row.detail).toContain(`rule 2 {"tool":"deploy","effect":"allow"}; rule 3 {"tool":"*","match":"x","effect":"allow"}`);
  expect(row.detail).not.toContain("read_file");
  expect(rail("approvals").state).toBe("default");
});

test("the owner's ask and deny rules read as tightened", () => {
  write({ rules: [{ tool: "run_command", match: "git push*", effect: "ask" }, { tool: "write_file", match: "secrets/*", effect: "deny" }] });
  const row = rail("approvals");
  expect(row).toMatchObject({ state: "tightened", source: file });
  expect(row.detail).toContain("rule 1");
  expect(row.detail).toContain("rule 2");
  expect(rail("ask-first").state).toBe("default");
});

test(".env files read in a workspace, and a chat using its own rules for peer work, both show", () => {
  write({ rules: [], readEnvFiles: { "/w1": true, "/w2": false }, peers: { workspaces: { "/w3": "own_rules", "/w4": "ask" } } });
  expect(rail("env-files")).toMatchObject({ state: "loosened", detail: "Readable in 1 workspace: /w1.", source: `${file}, readEnvFiles` });
  expect(rail("peer-work")).toMatchObject({ state: "loosened", source: `${file}, peers` });
  expect(rail("peer-work").detail).toContain("1 workspace: /w3");

  write({ rules: [], readEnvFiles: { "/w2": false }, peers: { mode: "ask", workspaces: { "/w4": "ask" } } });
  expect(rail("env-files").state).toBe("default");
  expect(rail("peer-work").state).toBe("default");
  write({ rules: [], peers: { mode: "own_rules" } });
  expect(rail("peer-work").detail).toContain("every workspace");
});

test("what the shell that started desk loosened or tightened shows with its variable", () => {
  config.unsandboxed = true;
  expect(rail("sandbox")).toMatchObject({ state: "loosened", source: "DESK_UNSANDBOXED=1 in the shell that started desk" });
  config.hide = ["/vault"];
  expect(rail("readable-folders")).toMatchObject({ state: "tightened", detail: "No extra folders. DESK_HIDE hides /vault." });
  config.readable = ["/opt/tools", "/opt/sdk"];
  const row = rail("readable-folders");
  expect(row.state).toBe("loosened");
  expect(row.detail).toBe("Commands can read 2 extra folders: /opt/tools, /opt/sdk. DESK_HIDE hides /vault.");
  expect(row.source).toContain("DESK_READABLE");
});

test("a file desk can't read gets one row that says tool calls fail, and the shell's rows stay", () => {
  writeFileSync(file, "{ broken");
  const ids = rails().map((row) => row.id);
  expect(ids.slice(0, 3)).toEqual(["sandbox", "readable-folders", "permissions-file"]);
  expect(ids).not.toContain("network");
  expect(rail("permissions-file")).toMatchObject({ state: "tightened", source: file });
  expect(rail("permissions-file").detail).toContain("not valid JSON");

  write({ rule: [] });
  expect(rail("permissions-file").detail).toContain("not a valid rules file");
});

test("every guard rail in the plan has a row, and with nothing changed none reads as loosened", () => {
  const switched = ["sandbox", "readable-folders", "env-files", "network", "ask-first", "skills-unasked", "approvals", "peer-work", "memory-saves", "browser-ports", "peer-limits", "reply-steps", "branch-limits", "child-limits"];
  const yoloRows = ["yolo", "yolo-risk-check", "yolo-caps", "yolo-always-ask", "yolo-dev-checkout"];
  const fixed = ["identity", "protected-files", "workspace-folders", "credential-fields", "ssh", "headers", "linked-folder", "yolo-sandbox", "dev-environment"];
  const all = rails();
  expect(all.map((row) => row.id)).toEqual([...switched, ...yoloRows, "terminal", "remote-setup", "turned-off", ...fixed.map((id) => `fixed-${id}`)]);
  expect(new Set(all.map((row) => row.state))).toEqual(new Set(["default", "fixed"]));
  for (const row of all.slice(-fixed.length)) expect(row).toMatchObject({ state: "fixed", howToChange: "No switch in v0.1." });
  for (const row of all) for (const text of [row.title, row.detail, row.source, row.howToChange]) expect(text.length).toBeGreaterThan(3);
  for (const id of yoloRows) expect(rail(id).detail).toContain("Not built yet");
});

test("a raised limit reads as loosened with both numbers, a lowered one as tightened", () => {
  write({ rules: [], limits: { peers: { maxHops: 5 }, replySteps: 40 } });
  const peers = rail("peer-limits");
  expect(peers).toMatchObject({ state: "loosened", source: `${file}, limits` });
  expect(peers.detail).toBe("messages waiting in one chat: 10; messages in a chain of chats: 5 (desk's default is 3); messages one task sends: 20.");
  expect(rail("reply-steps")).toMatchObject({ state: "tightened", detail: "steps: 40 (desk's default is 100)." });
  expect(rail("branch-limits")).toMatchObject({ state: "default", source: "desk's default" });

  // One raised number is enough, whatever else was lowered.
  write({ rules: [], limits: { branches: { maxDepth: 4 }, btw: { maxAtOnce: 6 } } });
  expect(rail("branch-limits").state).toBe("loosened");
});

test("a raised limit on chats under chats reads as loosened, a lowered one as tightened", () => {
  write({ rules: [], limits: { children: { maxLive: 8 } } });
  const children = rail("child-limits");
  expect(children).toMatchObject({ state: "loosened", source: `${file}, limits` });
  expect(children.detail).toContain("chats models started running at once in one family: 8 (desk's default is 4)");
  expect(children.detail).toContain("tokens for each chat a model starts: 500000;");

  write({ rules: [], limits: { children: { budgetTokens: 100_000, autoContinuesPerHour: 1 } } });
  expect(rail("child-limits").state).toBe("tightened");
  write({ rules: [], limits: { children: { triageTokens: 8000 } } });
  expect(rail("child-limits").state).toBe("loosened");
});

test("an owner's allow rule for start_chat or read_chat loosens nothing: desk already runs them", () => {
  write({ rules: [{ tool: "start_chat", effect: "allow" }, { tool: "read_chat", effect: "allow" }] });
  expect(rail("ask-first").state).toBe("default");
});

test("broken limits read as the defaults, and each limit row says the owner's numbers aren't in use", () => {
  write({ rules: [], limits: { replySteps: 500, peers: { maxHop: 9 } } });
  for (const id of ["peer-limits", "reply-steps", "branch-limits", "child-limits"]) {
    expect(rail(id).state).toBe("default");
    expect(rail(id).detail).toContain("Your limits aren't in use");
  }
  expect(rail("reply-steps").detail).toContain("steps: 100.");
  expect(rail("network").state).toBe("default");
});

test("YOLO's switches show once its setting is handed in: looser, tighter, or as shipped", () => {
  yolo = () => ({});
  for (const id of ["yolo", "yolo-risk-check", "yolo-caps", "yolo-always-ask", "yolo-dev-checkout"]) {
    expect(rail(id)).toMatchObject({ state: "default", source: "desk's default" });
    expect(rail(id).detail).not.toContain("Not built yet");
  }
  yolo = () => ({ riskCheck: false, capTokens: 9_000_000, inDevCheckout: true, alwaysAsk: [{ tool: "run_command", match: "git push*" }] });
  expect(rail("yolo-risk-check")).toMatchObject({ state: "loosened", source: `${file}, yolo` });
  expect(rail("yolo-caps").state).toBe("loosened");
  expect(rail("yolo-caps").detail).toContain("9000000 (desk's default is 2000000)");
  expect(rail("yolo-dev-checkout").state).toBe("loosened");
  expect(rail("yolo-always-ask")).toMatchObject({ state: "tightened", detail: "1 rule of yours still asking under YOLO." });

  // Less free disk needed is looser; more is tighter, like a smaller cap.
  yolo = () => ({ minFreeGB: 1 });
  expect(rail("yolo-caps").state).toBe("loosened");
  yolo = () => ({ minFreeGB: 5, capTokens: 1000, offAfterClosedMinutes: 1 });
  expect(rail("yolo-caps").state).toBe("tightened");
  yolo = () => ({ network: false });
  expect(rail("yolo")).toMatchObject({ state: "tightened", detail: "YOLO + network isn't offered." });
  yolo = () => ({ available: false, network: false });
  expect(rail("yolo")).toMatchObject({ state: "tightened", detail: "Off for every chat." });
});

test("new chats that start in YOLO, and a raised turn cap, read as loosened", () => {
  yolo = () => ({});
  expect(rail("yolo-caps").detail).toContain("turns an agent chat's session may take: 200");
  yolo = () => ({ newChats: true, capTurns: 1_000_000 });
  expect(rail("yolo")).toMatchObject({ state: "loosened", source: `${file}, yolo` });
  expect(rail("yolo").detail).toContain("Every chat you start begins in YOLO + network");
  expect(rail("yolo-caps").state).toBe("loosened");
  expect(rail("yolo-caps").detail).toContain("1000000 (desk's default is 200)");
  // Only YOLO + network is what a new chat starts in, so with it taken away nothing is loosened.
  yolo = () => ({ newChats: true, network: false });
  expect(rail("yolo")).toMatchObject({ state: "tightened", detail: "YOLO + network isn't offered." });
});

test("an agent trusted to run its tools without asking gets a loosened row of its own", () => {
  writeFileSync(settingsFile, JSON.stringify({ agents: { kiro: { on: true, trustTools: true }, codex: { on: true, trustTools: false }, maxLive: 3 } }));
  const trusted = rails().filter((row) => row.id.startsWith("agent-trust"));
  expect(trusted).toEqual([expect.objectContaining({ id: "agent-trust:kiro", state: "loosened", source: `${settingsFile}, agents.kiro.trustTools` })]);
  expect(trusted[0]!.title).toContain("kiro");
  expect(trusted[0]!.howToChange).toContain("Settings → Agents");
  writeFileSync(settingsFile, JSON.stringify({ agents: { kiro: { on: true } } }));
  expect(rails().filter((row) => row.id.startsWith("agent-trust"))).toEqual([]);
});

test("a YOLO setting that can't be read adds no rows beside the broken file's own", () => {
  writeFileSync(file, "{ broken");
  yolo = () => {
    throw new Error("not valid JSON");
  };
  const ids = rails().map((row) => row.id);
  expect(ids).toContain("permissions-file");
  expect(ids.filter((id) => id.startsWith("yolo"))).toEqual([]);
  expect(ids).toContain("fixed-identity");
});

test("tools and packages turned off in settings.json read as tightened, by count", () => {
  writeFileSync(settingsFile, JSON.stringify({ disabledTools: ["run_command", "search"], disabledPackages: ["peers"] }));
  expect(rail("turned-off")).toMatchObject({ state: "tightened", detail: "2 tools and 1 package are off.", source: settingsFile });
  writeFileSync(settingsFile, JSON.stringify({ disabledTools: "all", defaults: { model: "claude-b" } }));
  expect(rail("turned-off").state).toBe("default");
});

test("the terminal reads as loosened only while it is on, with its caps beside it", () => {
  expect(rail("terminal")).toMatchObject({ title: "Terminal: a shell outside the sandbox", state: "default", source: "desk's default" });
  expect(rail("terminal").detail).toBe("Off: no terminal can open. terminals at once: 6; KB of scrollback each: 1024.");
  write({ rules: [], terminal: { inDevMode: true, maxRunning: 9 } });
  expect(rail("terminal").state).toBe("default");

  write({ rules: [], terminal: { on: true, maxRunning: 9 } });
  expect(rail("terminal")).toMatchObject({ state: "loosened", source: `${file}, terminal` });
  expect(rail("terminal").detail).toContain("Refused in dev mode.");
  expect(rail("terminal").detail).toContain("terminals at once: 9 (desk's default is 6)");
  // Lowering a cap doesn't make a shell outside the sandbox any tighter.
  write({ rules: [], terminal: { on: true, inDevMode: true, maxRunning: 1 } });
  expect(rail("terminal").state).toBe("loosened");
  expect(rail("terminal").detail).toContain("Allowed in dev mode too.");

  write({ rules: [], terminal: { on: true, shell: "zsh" } });
  expect(rail("terminal")).toMatchObject({ state: "default", source: "desk's default" });
  expect(rail("terminal").detail).toStartWith("Off, because desk can't read its settings:");
});
