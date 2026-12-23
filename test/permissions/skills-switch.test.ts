// "Skills run without asking" (#120): the skill tool runs unasked as
// shipped, in every mode; the owner's switch off makes it ask like a tool
// without a row, under YOLO too; the owner's rules decide it either way; a
// switch desk can't read asks; and Guard rails shows off as a tightening.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardRailState } from "../../src/permissions/guard-rails.ts";
import { check, type Yolo } from "../../src/permissions/rules.ts";
import { loadSkillsSwitch, ownerRulesWithSwitches } from "../../src/permissions/skills-switch.ts";

const ws = "/work/space";
const yolo: Yolo = { mode: "yolo_network", alwaysAsk: [] };
let home: string;
let file: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "desk-skills-switch-")));
  file = join(home, "permissions.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (content: unknown) => writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
const skill = (mode?: Yolo) => check(ownerRulesWithSwitches(file), [], "skill", { name: "greet" }, ws, mode).effect;
const rails = () => guardRailState({ permissionsFile: file, settingsFile: join(home, "settings.json") });
const rail = () => rails().find((row) => row.id === "skills-unasked")!;

test("as shipped the skill tool runs without asking, in a normal chat and under YOLO", () => {
  expect(loadSkillsSwitch(file)).toEqual({ runWithoutAsking: true });
  expect(skill()).toBe("allow");
  expect(skill(yolo)).toBe("allow");
  write({ rules: [] });
  expect(skill()).toBe("allow");
  expect(rail().state).toBe("default");
  expect(rails().filter((row) => row.state === "loosened")).toEqual([]);
});

test("off, the skill tool asks, under YOLO too, and the row is a tightening", () => {
  write({ rules: [], skills: { runWithoutAsking: false } });
  expect(skill()).toBe("ask");
  expect(skill({ mode: "yolo", alwaysAsk: [] })).toBe("ask");
  expect(skill(yolo)).toBe("ask");
  expect(rail()).toMatchObject({ state: "tightened", source: `${file}, skills` });
  // Only the skill tool: the other tools keep desk's rows.
  expect(check(ownerRulesWithSwitches(file), [], "read_file", { path: "a" }, ws).effect).toBe("allow");
});

test("the owner's rules decide the skill tool whichever way the switch is", () => {
  write({ rules: [{ tool: "skill", effect: "allow" }], skills: { runWithoutAsking: false } });
  expect(skill()).toBe("allow");
  write({ rules: [{ tool: "skill", effect: "ask" }] });
  expect(skill()).toBe("ask");
  write({ rules: [{ tool: "skill", effect: "deny" }] });
  expect(skill(yolo)).toBe("deny");
  // desk's own row runs it, so an allow rule for it loosens nothing.
  write({ rules: [{ tool: "skill", effect: "allow" }] });
  expect(rails().find((row) => row.id === "ask-first")!.state).toBe("default");
});

test("a skills section desk can't read asks, and says why", () => {
  write({ rules: [], skills: { runWithoutAskin: true } });
  expect(loadSkillsSwitch(file)).toMatchObject({ runWithoutAsking: false, problem: expect.stringContaining("runWithoutAskin") });
  expect(skill()).toBe("ask");
  expect(rail()).toMatchObject({ state: "tightened", detail: expect.stringContaining("can't read its switch") });
});

test("a permissions.json that isn't JSON still stops every call, as before", () => {
  write("{ not json");
  expect(() => ownerRulesWithSwitches(file)).toThrow("is not valid JSON");
});
