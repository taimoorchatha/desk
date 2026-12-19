// Connector tools under desk's rules (docs/spec/connectors.md, decision 5 and
// package CNI): rules name tools by glob, a connector call is one resource, its
// card shows every argument, and what the owner loosens per server shows in
// Guard rails.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardRailState } from "../../src/permissions/guard-rails.ts";
import { alwaysRule, BUILTIN_RULES, check, decide, loadConnectorSwitches, resourceOf } from "../../src/permissions/rules.ts";
import type { PermissionRule } from "../../src/types.ts";

const ws = "/work/space";
let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-cni-"));
  file = join(home, "permissions.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (content: unknown) => writeFileSync(file, JSON.stringify(content));
const effect = (rules: PermissionRule[], tool: string, input: unknown = {}) => check(rules, [], tool, input, ws).effect;

test("a rule's tool is a glob: notion__* names every Notion tool and no other server's", () => {
  const rules: PermissionRule[] = [
    { tool: "notion__*", effect: "deny" },
    { tool: "notion__notion-search", effect: "allow" },
  ];
  expect(effect(rules, "notion__notion-fetch")).toBe("deny");
  expect(effect(rules, "notion__notion-search")).toBe("allow");
  expect(effect(rules, "notionx__notion-fetch")).toBe("ask");
  expect(effect(rules, "wiki__notion__x")).toBe("ask");
  // The deny holds against the thread's "Always", as any owner's deny does.
  const always = alwaysRule({ tool: "notion__notion-fetch", resource: "" });
  expect(check(rules, [always], "notion__notion-fetch", {}, ws).effect).toBe("deny");
});

test("every rule that names one tool, or the bare *, matches as it did before", () => {
  for (const rule of BUILTIN_RULES.filter((row) => row.tool !== "*")) {
    const named = { ...rule, effect: "deny" as const };
    const resource = rule.match ?? "x";
    expect(decide([named], { tool: rule.tool, resource })).toBe("deny");
    expect(decide([named], { tool: `${rule.tool}s`, resource })).toBe("ask");
    expect(decide([named], { tool: `x${rule.tool}`, resource })).toBe("ask");
  }
  expect(decide([{ tool: "*", effect: "deny" }], { tool: "notion__notion-search", resource: "" })).toBe("deny");
  // Letter case counts in a tool's name, even where paths ignore it.
  expect(decide([{ tool: "Notion__*", effect: "deny" }], { tool: "notion__x", resource: "", ignoreCase: true })).toBe("ask");
});

// decide runs for each part of every command, so desk's rows must cost what
// they did before tools became globs. A glob's cost grows with its length, a
// whole-name compare's doesn't: 20 decides took 1.6 s taking this rule apart.
test("a rule naming one tool is compared whole, never taken apart as a glob", () => {
  const rules: PermissionRule[] = [...BUILTIN_RULES, { tool: "x".repeat(1_000_000), effect: "deny" }];
  const start = performance.now();
  for (let i = 0; i < 20; i++) expect(decide(rules, { tool: "read_file", resource: "a" })).toBe("allow");
  expect(performance.now() - start).toBeLessThan(200);
});

test("a connector call is one resource, \"\": a path it sends is never read as one in this folder", () => {
  expect(resourceOf("notion__notion-fetch", { path: "../../secrets", url: "https://x.com", command: "rm -rf /" }, ws)).toBe("");
  // A deny on a path binds desk's file tools, not a server's own argument.
  const rules: PermissionRule[] = [{ tool: "*", match: "secrets*", effect: "deny" }];
  expect(effect(rules, "read_file", { path: "secrets/a" })).toBe("deny");
  expect(effect(rules, "notes__read", { path: "secrets/a" })).toBe("ask");
});

test("a connector call asks by default, under YOLO too, and its card shows every argument as indented JSON", () => {
  const input = { query: "Q3 plan", filters: { owner: "me" } };
  const verdict = check([], [], "notion__notion-search", input, ws);
  expect(verdict).toEqual({ effect: "ask", summary: JSON.stringify(input, null, 2), asks: [""] });
  expect(verdict.summary).toContain('\n  "query": "Q3 plan"');
  expect(check([], [], "notion__notion-search", undefined, ws).summary).toBe("{}");
  const yolo = { mode: "yolo_network" as const, alwaysAsk: [] };
  expect(check([{ tool: "run_command", match: "network", effect: "allow" }], [], "notion__notion-search", input, ws, yolo).effect).toBe("ask");
});

// Indenting grows with the square of the nesting: a 24 KB input made a 288 MB
// ask, stored in the log and sent to every tab.
test("a deeply nested input's card is its compact JSON, still every argument", () => {
  const depth = 3000;
  const input = JSON.parse(`{"query":${"[".repeat(depth)}"x"${"]".repeat(depth)}}`);
  expect(check([], [], "notion__notion-search", input, ws).summary).toBe(JSON.stringify(input));
  const shallow = JSON.parse(`{"query":${"[".repeat(19)}"x"${"]".repeat(19)}}`);
  expect(check([], [], "notion__notion-search", shallow, ws).summary).toBe(JSON.stringify(shallow, null, 2));
});

test("Always for this thread allows the whole tool in this chat, and no other tool", () => {
  const always = alwaysRule({ tool: "notion__notion-search", resource: "" });
  expect(always).toEqual({ tool: "notion__notion-search", match: "", effect: "allow" });
  expect(check([], [always], "notion__notion-search", { query: "anything else" }, ws).effect).toBe("allow");
  expect(check([], [always], "notion__notion-fetch", { id: "1" }, ws).effect).toBe("ask");
});

test("Always escapes the tool's name, so a call named * leaves no rule for every tool", () => {
  const always = alwaysRule({ tool: "*", resource: "" });
  expect(always.tool).toBe("\\*");
  expect(decide([always], { tool: "notion__notion-fetch", resource: "" })).toBe("ask");
  expect(decide([always], { tool: "*", resource: "" })).toBe("allow");
});

test("a glob rule on browser_navigate binds a new tab too", () => {
  const tab = { action: "new", url: "https://example.com/" };
  expect(effect([{ tool: "browser_nav*", effect: "deny" }], "browser_tabs", tab)).toBe("deny");
  expect(effect([{ tool: "browser_navigate", effect: "deny" }], "browser_tabs", tab)).toBe("deny");
  // The network the page needs still follows the owner's network rule.
  const allowAll: PermissionRule[] = [{ tool: "*", effect: "allow" }];
  expect(effect(allowAll, "browser_tabs", tab)).toBe("allow");
});

test("permissions.json's connectors section: per server, strict, from the owner's file only", () => {
  expect(loadConnectorSwitches(file)).toEqual({});
  const section = { notes: { network: true, readable: ["~/Documents/notes"] }, wiki: { localAddress: true } };
  write({ rules: [], connectors: section });
  expect(loadConnectorSwitches(file)).toEqual(section);
  write({ rules: [], connectors: { notes: { netwrok: true } } });
  expect(() => loadConnectorSwitches(file)).toThrow("not a valid rules file");
  write({ rules: [], connectors: { "My Wiki": { localAddress: true } } });
  expect(() => loadConnectorSwitches(file)).toThrow("not a valid rules file");
  write({ rules: [], connectors: { notes: { readable: ["Documents"] } } });
  expect(() => loadConnectorSwitches(file)).toThrow("not a valid rules file");
  write({ rules: [], connectors: { notes: { network: "yes" } } });
  expect(() => loadConnectorSwitches(file)).toThrow("not a valid rules file");
});

test("Guard rails shows each loosened connector, and nothing for one that loosens nothing", () => {
  const rails = () => guardRailState({ permissionsFile: file, settingsFile: join(home, "settings.json") });
  const connectorRows = () => rails().filter((row) => row.id.startsWith("connector-"));
  expect(connectorRows()).toEqual([]);
  write({ rules: [], connectors: { notes: { network: true, readable: ["~/Documents/notes", "/srv/wiki"] }, wiki: { localAddress: true }, quiet: { network: false, readable: [] } } });
  const [notes, wiki, ...rest] = connectorRows();
  expect(rest).toEqual([]);
  expect(notes).toMatchObject({ id: "connector-notes", state: "loosened", source: `${file}, connectors.notes` });
  expect(notes!.detail).toBe("Its local server has the network, for everything it runs, with no card. Its local server can read ~/Documents/notes, /srv/wiki.");
  expect(wiki).toMatchObject({ id: "connector-wiki", state: "loosened", source: `${file}, connectors.wiki` });
  expect(wiki!.detail).toContain("never desk's own port");
  expect(wiki!.howToChange).toContain("connectors.wiki in permissions.json");
  // A section desk can't read stops every call, and its one row says so.
  write({ rules: [], connectors: { notes: { network: 1 } } });
  expect(rails().map((row) => row.id)).toContain("permissions-file");
  expect(connectorRows()).toEqual([]);
});
