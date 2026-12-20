// Whether a memory save may skip the owner's card (docs/spec/memory.md,
// decision 7): only for a folder the owner listed, never for every chat, never
// when the save must ask, and never on a file desk can't read.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { savesWithoutAsking } from "../../src/memory/consent.ts";
import { isProtected } from "../../src/sandbox/index.ts";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-consent-"));
  file = join(home, "permissions.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (content: unknown) => writeFileSync(file, JSON.stringify(content));
const folder = (path: string) => ({ folder: path });

test("with no switch every save asks", () => {
  expect(savesWithoutAsking(file, { scope: folder("/code/desk") })).toBe(false);
  write({ rules: [] });
  expect(savesWithoutAsking(file, { scope: folder("/code/desk") })).toBe(false);
});

test("a listed folder saves without asking, and only that folder", () => {
  write({ rules: [], memory: { saveWithoutAsking: ["/code/desk"] } });
  expect(savesWithoutAsking(file, { scope: folder("/code/desk") })).toBe(true);
  expect(savesWithoutAsking(file, { scope: folder("/code/desk/pkg") })).toBe(false);
  expect(savesWithoutAsking(file, { scope: folder("/code") })).toBe(false);
  expect(savesWithoutAsking(file, { scope: folder("/code/desk-two") })).toBe(false);
});

test("a file broken outside the memory section saves nothing without asking", () => {
  write({ rules: [], yolo: { riskChek: false }, memory: { saveWithoutAsking: ["/code/desk"] } });
  expect(savesWithoutAsking(file, { scope: folder("/code/desk") })).toBe(false);
});

test("a memory for every chat, or a save that must ask, asks whatever the switch says", () => {
  write({ rules: [], memory: { saveWithoutAsking: ["/code/desk"] } });
  expect(savesWithoutAsking(file, { scope: "owner" })).toBe(false);
  expect(savesWithoutAsking(file, { scope: folder("/code/desk"), askAlways: true })).toBe(false);
});

test("a broken section or file asks", () => {
  write({ rules: [], memory: { saveWithoutAsking: ["/code/desk"], extra: true } });
  expect(savesWithoutAsking(file, { scope: folder("/code/desk") })).toBe(false);
  writeFileSync(file, "{ not json");
  expect(savesWithoutAsking(file, { scope: folder("/code/desk") })).toBe(false);
});

test("the decision is a guard rail: no tool or command can edit consent.ts", () => {
  const checkout = resolve(import.meta.dir, "../..");
  expect(isProtected(join(checkout, "src/memory/consent.ts"))).toBe(true);
  expect(isProtected(join(checkout, "src/memory/store.ts"))).toBe(false);
});
