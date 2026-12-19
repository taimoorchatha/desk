// The connectors section of settings.json (docs/spec/connectors.md, decision 3).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings } from "../../src/settings/file.ts";

let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-settings-connectors-"));
  file = join(home, "settings.json");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const notion = { id: "notion", name: "Notion", kind: "remote", url: "https://mcp.notion.com/mcp", on: true, toolsOff: ["notion-delete-pages"] };
const notes = { id: "notes", name: "Notes", kind: "local", command: ["/opt/homebrew/bin/notes-mcp"], env: { LOG_LEVEL: "info" }, secretEnv: ["NOTES_TOKEN"], on: true };

function problemWith(connectors: unknown): string | undefined {
  writeFileSync(file, JSON.stringify({ connectors }));
  return readSettings(file).problem;
}

test("the spec's example reads as it is, with a key a later desk adds kept", () => {
  const connectors = { servers: [{ ...notion, later: 1 }, notes], maxLocal: 4, idleMinutes: 10 };
  writeFileSync(file, JSON.stringify({ connectors }));
  const { settings, problem } = readSettings(file);
  expect(problem).toBeUndefined();
  expect(settings.connectors as unknown).toEqual(connectors);
});

test("an id that could hold __ or isn't lower-case is refused", () => {
  for (const id of ["a__b", "a--b", "Notion", "-a", "a-", "", "a".repeat(21)]) {
    expect(problemWith({ servers: [{ ...notion, id }] })).toContain("servers");
  }
  expect(problemWith({ servers: [{ ...notion, id: "my-wiki-2" }] })).toBeUndefined();
});

test("two servers with one id, a remote one without a url and a local one without a command are refused", () => {
  expect(problemWith({ servers: [notion, { ...notes, id: "notion" }] })).toContain("same id");
  const { url: _url, ...noUrl } = notion;
  expect(problemWith({ servers: [noUrl] })).toContain("needs a url");
  const { command: _command, ...noCommand } = notes;
  expect(problemWith({ servers: [noCommand] })).toContain("needs a url");
});

test("a url that isn't http or https is refused", () => {
  expect(problemWith({ servers: [{ ...notion, url: "file:///etc/passwd" }] })).toContain("url");
  expect(problemWith({ servers: [{ ...notion, url: "not a url" }] })).toContain("url");
});

test("the local limits are bounded", () => {
  expect(problemWith({ maxLocal: 0 })).toContain("maxLocal");
  expect(problemWith({ idleMinutes: 0.5 })).toContain("idleMinutes");
});
