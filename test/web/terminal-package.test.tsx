// The terminal package's place on the page (docs/spec/terminal.md, decisions 6
// and 11): its contributions, and that settings.json can't turn it off, since
// its switch is a guard rail that must stay in view.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { SHOWS_GUARD_RAILS } from "../../src/web/guard-rail-packages.ts";
import { NOT_OFFERED, switchablePackages, switchPackage, unregisterDisabledPackages } from "../../src/web/disabled-packages.ts";
import { terminal } from "../../src/web/packages/terminal/index.ts";
import { refreshTerminals } from "../../src/web/packages/terminal/status.tsx";
import { threads } from "../../src/web/packages/threads/index.ts";
import { contributionsOf, register, registeredIds, Slot, unregister } from "../../src/web/slots.tsx";
import { byText, fakeDesk, renderInto } from "./terminal-opening-kit.ts";

const realFetch = globalThis.fetch;
let leftRegistered: string[];

beforeEach(() => {
  leftRegistered = [];
  for (const pkg of [threads, terminal]) {
    if (registeredIds().includes(pkg.id)) continue;
    register(pkg);
    leftRegistered.push(pkg.id);
  }
});
afterEach(async () => {
  for (const id of leftRegistered) unregister(id);
  fakeDesk({ on: false });
  await refreshTerminals();
  globalThis.fetch = realFetch;
});

test("the terminal is one of the packages that show a loosened guard rail, so it can't be hidden", async () => {
  expect(SHOWS_GUARD_RAILS).toContain("terminal");
  expect(NOT_OFFERED).toContain("terminal");
  expect(switchablePackages().map((each) => each.id)).not.toContain("terminal");
  await expect(switchPackage("terminal", false)).rejects.toThrow("can't be turned off");
});

test("a hand-edited disabledPackages can't take the terminal away", async () => {
  globalThis.fetch = (async () => Response.json({ file: { disabledPackages: ["terminal"] } })) as unknown as typeof fetch;
  await unregisterDisabledPackages();
  expect(registeredIds()).toContain("terminal");
});

test("it adds a status item, a Settings section, a command and a key, and an entry to the threads.new slot", () => {
  const owned = (name: string) => contributionsOf(name).length;
  expect(owned("status")).toBeGreaterThan(0);
  expect(owned("settings.section")).toBeGreaterThan(0);
  expect(contributionsOf("command").map((each) => each.id)).toContain("terminal.new");
  expect((contributionsOf("keybinding") as { keys: string }[]).map((each) => each.keys)).toContain("Ctrl+Shift+`");
  expect(contributionsOf("threads.new")).toHaveLength(1);
});

test("the New thread panel's slot shows New terminal once the switch is on, and not before", async () => {
  fakeDesk({ on: false });
  await refreshTerminals();
  const ui = await renderInto(<Slot name="threads.new" props={{ folder: "/x", onDone: () => {} }} />);
  expect(byText(ui.container, "button", "New terminal")).toBeUndefined();

  fakeDesk({ on: true });
  await act(async () => void (await refreshTerminals()));
  expect(byText(ui.container, "button", "New terminal")).toBeDefined();
  await ui.done();
});
