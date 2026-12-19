// The agent's browser in the rules (docs/spec/browser.md, GR-B4): which of its
// calls ask, and what a card's "Always" allows.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alwaysRule, check, resourceOf } from "../../src/permissions/rules.ts";
import type { PermissionRule, PermMode } from "../../src/types.ts";

let dir: string;
let ws: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "desk-browser-rules-")));
  ws = join(dir, "work");
  mkdirSync(ws);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const page = { url: "https://example.com/a?b=1" };
const effect = (owner: PermissionRule[], tool: string, input: unknown, mode: PermMode = "default", thread: PermissionRule[] = []) =>
  check(owner, thread, tool, input, ws, { mode, alwaysAsk: [] }).effect;
const networkAllow: PermissionRule = { tool: "run_command", match: "network", effect: "allow" };

test("a web page with the network off asks on the network resource, and a workspace page doesn't", () => {
  const verdict = check([], [], "browser_navigate", page, ws);
  expect(verdict).toMatchObject({ effect: "ask", summary: "https://example.com", asks: ["network"] });
  writeFileSync(join(ws, "report.html"), "x");
  expect(check([], [], "browser_navigate", { url: `file://${ws}/report.html` }, ws)).toMatchObject({ effect: "allow", summary: "report.html" });
  expect(effect([], "browser_navigate", { go: "back" })).toBe("allow");
});

test("the other browser tools run with no card, and browser_upload asks every time, under YOLO too", () => {
  for (const tool of ["browser_click", "browser_type", "browser_read", "browser_screenshot", "browser_console", "browser_network", "browser_tabs", "browser_close"]) {
    expect(effect([], tool, {})).toBe("allow");
  }
  expect(effect([], "browser_save_download", { download: "d1", path: "out/report.pdf" })).toBe("allow");
  const upload = { ref: "e3", paths: ["a.txt"] };
  for (const mode of ["default", "yolo", "yolo_network"] as const) expect(effect([networkAllow], "browser_upload", upload, mode)).toBe("ask");
  expect(check([], [], "browser_upload", { ref: "e3", paths: ["b.txt", "a.txt"] }, ws).summary).toBe("a.txt\nb.txt");
});

test("Always on the network card writes the command's rule, and then a curl with network runs", () => {
  const asked = check([], [], "browser_navigate", page, ws);
  expect(asked.asks).toEqual(["network"]);
  // What asks.ts writes for it: the rule commands use, not a browser rule.
  const thread = [alwaysRule({ tool: "run_command", resource: "network" })];
  expect(thread).toEqual([networkAllow]);
  expect(effect([], "browser_navigate", page, "default", thread)).toBe("allow");
  expect(effect([], "run_command", { command: "curl https://example.com", network: true }, "default", thread)).toBe("allow");
});

test("the owner's deny on network refuses the browser, and YOLO + network runs it", () => {
  const deny: PermissionRule = { tool: "run_command", match: "network", effect: "deny" };
  expect(effect([deny], "browser_navigate", page)).toBe("deny");
  expect(effect([deny], "browser_navigate", page, "yolo_network")).toBe("deny");
  expect(effect([], "browser_navigate", page, "yolo")).toBe("ask");
  expect(effect([], "browser_navigate", page, "yolo_network")).toBe("allow");
  expect(effect([networkAllow], "browser_navigate", page)).toBe("allow");
});

test("an ask rule on browser_navigate with an allow rule for one site makes an allowlist, and YOLO doesn't set it aside", () => {
  const owner: PermissionRule[] = [{ tool: "browser_navigate", effect: "ask" }, { tool: "browser_navigate", match: "https://docs.example.com", effect: "allow" }, networkAllow];
  expect(effect(owner, "browser_navigate", { url: "https://docs.example.com/guide" })).toBe("allow");
  expect(check(owner, [], "browser_navigate", page, ws)).toMatchObject({ effect: "ask", asks: ["https://example.com"] });
  expect(effect(owner, "browser_navigate", page, "yolo_network")).toBe("ask");
  expect(effect(owner, "browser_navigate", page, "default", [alwaysRule({ tool: "browser_navigate", resource: "https://example.com" })])).toBe("allow");
});

test("a download path and an upload list are read as real workspace paths", () => {
  writeFileSync(join(ws, "a.txt"), "x");
  symlinkSync(join(ws, "a.txt"), join(ws, "link.txt"));
  expect(resourceOf("browser_save_download", { download: "d1", path: "out/x.pdf" }, ws)).toBe("out/x.pdf");
  expect(resourceOf("browser_upload", { ref: "e1", paths: ["link.txt", 7, "a.txt"] }, ws)).toBe("a.txt\na.txt");
  expect(resourceOf("browser_navigate", { url: "javascript:alert(1)" }, ws)).toBe("");
  expect(resourceOf("browser_navigate", { url: "not a url" }, ws)).toBe("");
});

test("a workspace file named network is a path, not a need for the network", () => {
  const verdict = check([{ tool: "browser_save_download", match: "network", effect: "ask" }], [], "browser_save_download", { download: "d1", path: "network" }, ws);
  expect(verdict).toMatchObject({ effect: "ask", summary: "network", asks: ["network"] });
});

test("an owner's rule on one uploaded file is read for each file, not for the whole list", () => {
  const denySecrets: PermissionRule[] = [{ tool: "browser_upload", effect: "allow" }, { tool: "browser_upload", match: "secrets/*", effect: "deny" }];
  expect(effect(denySecrets, "browser_upload", { ref: "e1", paths: ["secrets/api.txt"] })).toBe("deny");
  expect(effect(denySecrets, "browser_upload", { ref: "e1", paths: ["secrets/api.txt", "a.txt"] })).toBe("deny");
  const allowPublic: PermissionRule[] = [{ tool: "browser_upload", match: "public/*", effect: "allow" }];
  expect(effect(allowPublic, "browser_upload", { ref: "e1", paths: ["public/a.txt"] })).toBe("allow");
  expect(effect(allowPublic, "browser_upload", { ref: "e1", paths: ["public/a.txt", "secrets/api.txt"] })).toBe("ask");
});

test("an upload asks about each path, and an empty list still asks", () => {
  const verdict = check([], [], "browser_upload", { ref: "e1", paths: ["b.txt", "a.txt"] }, ws);
  expect(verdict).toMatchObject({ effect: "ask", summary: "a.txt\nb.txt", asks: ["a.txt", "b.txt"] });
  expect(effect([], "browser_upload", { ref: "e1", paths: [] })).toBe("ask");
});

test("a tab opened with a url is a navigation: the network card, the network deny and the site allowlist all apply", () => {
  const tab = { action: "new", url: "https://example.com/a" };
  const deny: PermissionRule = { tool: "run_command", match: "network", effect: "deny" };
  expect(check([], [], "browser_tabs", tab, ws)).toMatchObject({ effect: "ask", summary: "https://example.com", asks: ["network"] });
  expect(effect([deny], "browser_tabs", tab)).toBe("deny");
  expect(effect([networkAllow], "browser_tabs", tab)).toBe("allow");
  expect(effect([], "browser_tabs", { action: "new" })).toBe("allow");
  expect(effect([], "browser_tabs", { action: "list" })).toBe("allow");

  const allowlist: PermissionRule[] = [{ tool: "browser_navigate", effect: "ask" }, { tool: "browser_navigate", match: "https://docs.example.com", effect: "allow" }, networkAllow];
  expect(effect(allowlist, "browser_tabs", { action: "new", url: "https://docs.example.com/guide" })).toBe("allow");
  expect(effect(allowlist, "browser_tabs", tab)).toBe("ask");
  expect(effect([{ tool: "browser_navigate", match: "https://example.com", effect: "deny" }], "browser_tabs", tab)).toBe("deny");
  expect(effect([{ tool: "browser_tabs", effect: "deny" }], "browser_tabs", tab)).toBe("deny");
  // What asks.ts writes for the tab's card is a rule on browser_tabs.
  expect(effect(allowlist, "browser_tabs", tab, "default", [alwaysRule({ tool: "browser_tabs", resource: "https://example.com" })])).toBe("allow");
});

const loopback = { url: "http://127.0.0.1:8765" };
const privateHosts = ["http://192.168.1.5/", "http://169.254.169.254/latest", "http://10.0.0.1:8080/", "http://[fe80::1]/"];

// On macOS; Linux's loopback rule is the next test.
test("a loopback or private address doesn't ask for the network: the tool refuses it, or the owner's port opens it", () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    const deny: PermissionRule = { tool: "run_command", match: "network", effect: "deny" };
    expect(check([], [], "browser_navigate", loopback, ws).effect).toBe("allow");
    expect(check([deny], [], "browser_navigate", loopback, ws).effect).toBe("allow");
    expect(check([], [], "browser_navigate", { url: "http://localhost:5173/" }, ws).effect).toBe("allow");
    expect(check([], [], "browser_tabs", { action: "new", ...loopback }, ws).effect).toBe("allow");
    for (const url of privateHosts) expect(check([], [], "browser_navigate", { url }, ws).effect).toBe("allow");
    expect(check([], [], "browser_navigate", { url: "http://8.8.8.8/" }, ws).asks).toEqual(["network"]);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
});

test("on Linux a loopback port opens only with the network on, so its page asks for the network", () => {
  const macos = process.platform;
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    expect(check([], [], "browser_navigate", loopback, ws)).toMatchObject({ effect: "ask", asks: ["network"] });
    expect(check([], [], "browser_navigate", { url: "http://192.168.1.5/" }, ws).effect).toBe("allow");
  } finally {
    Object.defineProperty(process, "platform", { value: macos });
  }
});
