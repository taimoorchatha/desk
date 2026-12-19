// The owner's local ports for the agent's browser (docs/spec/browser.md, GR-B4).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { guardRailState } from "../../src/permissions/guard-rails.ts";
import { loadBrowserPorts, loadRules } from "../../src/permissions/rules.ts";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-browser-ports-"));
  file = join(dir, "permissions.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const setPorts = (localPorts: unknown) => writeFileSync(file, JSON.stringify({ rules: [], browser: { localPorts } }));

test("localPorts refuses desk's own port, ports under 1024 and more than 10, and a bad file stops every tool call", () => {
  setPorts([5173, 8080]);
  expect(loadBrowserPorts(file)).toEqual([5173, 8080]);
  expect(loadBrowserPorts(join(dir, "none.json"))).toEqual([]);
  const saved = config.port;
  config.port = 4141;
  try {
    for (const bad of [[4141], [80], [1023], [65536], [1.5], Array.from({ length: 11 }, (_, at) => 5000 + at)]) {
      setPorts(bad);
      expect(() => loadBrowserPorts(file)).toThrow("not a valid rules file");
      expect(() => loadRules(file)).toThrow();
    }
    setPorts(Array.from({ length: 10 }, (_, at) => 5000 + at));
    expect(loadBrowserPorts(file)).toHaveLength(10);
  } finally {
    config.port = saved;
  }
});

test("the Guard rails page counts an open port as loosened, and shows the browser's other rows", () => {
  const rail = (id: string) => guardRailState({ permissionsFile: file, settingsFile: join(dir, "settings.json") }).find((row) => row.id === id)!;
  expect(rail("browser-ports")).toMatchObject({ title: "Local ports the browser can reach", state: "default" });
  setPorts([5173]);
  expect(rail("browser-ports")).toMatchObject({ state: "loosened", source: `${file}, browser` });
  expect(rail("browser-ports").detail).toContain("5173");
  expect(rail("fixed-credential-fields")).toMatchObject({ title: "Typing into credential fields", state: "fixed" });
  expect(rail("network").title).toBe("Network for commands and the browser");
});
