// permissions.json's memory section (docs/spec/memory.md, MMB): a strict list
// of folders where chats save memories without asking, shown in Guard rails
// as loosened, one row a folder. It is off by default, and a broken section
// turns nothing on.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePermissions } from "../../src/permissions/file.ts";
import { loadMemorySwitch } from "../../src/permissions/memory.ts";
import { guardRailState } from "../../src/permissions/guard-rails.ts";
import { check } from "../../src/permissions/rules.ts";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-memory-switch-"));
  file = join(home, "permissions.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (content: unknown) => writeFileSync(file, JSON.stringify(content));
const memoryRows = () => guardRailState({ permissionsFile: file, settingsFile: join(home, "settings.json") }).filter((row) => row.id.startsWith("memory-saves"));

test("with no file, or no memory section, no folder saves without asking, and Guard rails says every save asks", () => {
  expect(loadMemorySwitch(file)).toEqual({ saveWithoutAsking: [] });
  write({ rules: [] });
  expect(loadMemorySwitch(file)).toEqual({ saveWithoutAsking: [] });
  expect(memoryRows()).toEqual([
    expect.objectContaining({ id: "memory-saves", state: "default", source: "desk's default", detail: "A memory a chat proposes waits for your answer on a card that shows its exact text." }),
  ]);
});

test("each folder the owner lists is its own loosened row, naming the file", () => {
  write({ rules: [], memory: { saveWithoutAsking: ["/code/desk", "/code/site"] } });
  expect(loadMemorySwitch(file)).toEqual({ saveWithoutAsking: ["/code/desk", "/code/site"] });
  const rows = memoryRows();
  expect(rows.map((row) => [row.id, row.state, row.title])).toEqual([
    ["memory-saves:/code/desk", "loosened", "Memories chats save in /code/desk"],
    ["memory-saves:/code/site", "loosened", "Memories chats save in /code/site"],
  ]);
  expect(rows[0]!.source).toBe(`${file}, memory.saveWithoutAsking`);
  expect(rows[0]!.howToChange).toContain("Settings → Memory");
});

test("a misspelt key, a path that isn't absolute or a broken file lists no folder and says why", () => {
  const broken = [
    { rules: [], memory: { saveWithoutAsk: ["/code/desk"] } },
    { rules: [], memory: { saveWithoutAsking: ["~/code/desk"] } },
    { rules: [], memory: { saveWithoutAsking: "/code/desk" } },
  ];
  for (const content of broken) {
    write(content);
    const loaded = loadMemorySwitch(file);
    expect(loaded.saveWithoutAsking).toEqual([]);
    expect(loaded.problem).toContain(file);
    expect(memoryRows()).toEqual([expect.objectContaining({ id: "memory-saves", state: "default" })]);
    expect(memoryRows()[0]!.detail).toStartWith("Every save asks you, because desk can't read the memory section:");
  }
  writeFileSync(file, "{ not json");
  expect(loadMemorySwitch(file).saveWithoutAsking).toEqual([]);
  expect(loadMemorySwitch(file).problem).toContain("is not valid JSON");
});

// Settings can't save over a file the rest of desk refuses, so a folder left
// listed there could not be turned off: it reads off, as the terminal does.
test("a file broken outside the memory section lists no folder and says why", () => {
  const broken = [
    { rules: [], yolo: { riskChek: false }, memory: { saveWithoutAsking: ["/code/desk"] } },
    { rules: [{ tool: "bash" }], memory: { saveWithoutAsking: ["/code/desk"] } },
    { memory: { saveWithoutAsking: ["/code/desk"] } },
  ];
  for (const content of broken) {
    write(content);
    const loaded = loadMemorySwitch(file);
    expect(loaded.saveWithoutAsking).toEqual([]);
    expect(loaded.problem).toBeTruthy();
  }
});

test("the owner's writer keeps the memory section, and keeps it as a version", () => {
  writePermissions(file, (owner) => ({ ...owner, memory: { saveWithoutAsking: ["/code/desk"] } }));
  writePermissions(file, (owner) => ({ ...owner, readEnvFiles: { "/code/desk": true } }));
  expect(JSON.parse(readFileSync(file, "utf8")).memory).toEqual({ saveWithoutAsking: ["/code/desk"] });
  expect(loadMemorySwitch(file).saveWithoutAsking).toEqual(["/code/desk"]);
});

test("desk's own rows let the memory tools start with no card, and the owner's deny still refuses", () => {
  for (const tool of ["recall", "remember", "forget"]) {
    expect(check([], [], tool, {}, home).effect).toBe("allow");
    expect(check([{ tool, effect: "deny" }], [], tool, {}, home).effect).toBe("deny");
  }
});
