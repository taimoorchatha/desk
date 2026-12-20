// The status item `>_ 2` (docs/spec/terminal.md, decision 11): shown while any
// terminal runs, listing them on click; read on load, on focus and when
// Settings changes the switch, and polled only while the switch is on.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { GUARD_RAILS_CHANGED } from "../../src/web/api.ts";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { EMPTY_LAYOUT, itemKey, leaves, openTerminal, type Layout } from "../../src/web/packages/panes/layout.ts";
import { rememberRestart } from "../../src/web/packages/terminal/socket.ts";
import { refreshTerminals, TerminalsStatus } from "../../src/web/packages/terminal/status.tsx";
import { byText, fakeDesk, findAll, propsOf, renderInto, type FakeTerminal } from "./terminal-opening-kit.ts";

const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
let intervals: { run: () => void; ms: number; cleared: boolean }[];
let layout: Layout;

beforeEach(() => {
  (globalThis as any).location = { hash: "" };
  layout = EMPTY_LAYOUT;
  attachShell({ layout: () => layout, change: (next) => void (layout = next), close() {} });
  intervals = [];
  globalThis.setInterval = ((run: () => void, ms: number) => {
    intervals.push({ run, ms, cleared: false });
    return intervals.length;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: number) => void (intervals[id - 1]!.cleared = true)) as unknown as typeof clearInterval;
});
afterEach(async () => {
  delete (globalThis as any).location;
  attachShell(null);
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
  fakeDesk({ on: false });
  await refreshTerminals();
  globalThis.fetch = realFetch;
});

const running = (id: string, folder: string, title = ""): FakeTerminal => ({ id, folder, title, state: "running" });
const polls = () => intervals.filter((each) => !each.cleared && each.ms === 5000);

test("nothing shows while the switch is off, and the poll asks the guard rails, not the terminals", async () => {
  const desk = fakeDesk({ on: false });
  const ui = await renderInto(<TerminalsStatus page={null} />);
  expect(ui.text()).toBe("");
  expect(polls()).toHaveLength(1);
  await act(async () => polls()[0]!.run());
  expect(desk.sent.map((sent) => sent.path)).toEqual(["/api/terminals", "/api/guard-rails"]);
  await ui.done();
});

test("a terminal started from another device after the page saw the switch off shows at the next poll", async () => {
  const desk = fakeDesk({ on: false });
  const ui = await renderInto(<TerminalsStatus page={null} />);
  desk.on = true;
  desk.terminals.push(running("x", "/home/me"));
  await act(async () => polls()[0]!.run());
  await act(async () => {});
  expect(ui.text()).toBe(">_ 1");
  await ui.done();
});

test("while the switch stays on and desk refuses, the poll does not ask the terminals every tick", async () => {
  const asked: string[] = [];
  globalThis.fetch = (async (path: string) => {
    asked.push(path);
    if (path === "/api/terminals") return new Response("Terminals are off in dev mode unless terminal.inDevMode is on.", { status: 403 });
    return Response.json({ rails: [], versions: [], terminal: { on: true, inDevMode: false } });
  }) as unknown as typeof fetch;
  const ui = await renderInto(<TerminalsStatus page={null} />);
  for (let tick = 0; tick < 4; tick++) await act(async () => polls()[0]!.run());
  expect(asked.filter((path) => path === "/api/terminals").length).toBeLessThanOrEqual(2);
  await ui.done();
});

test("the count is of running terminals only, and the list names them as text", async () => {
  fakeDesk({ on: true, terminals: [running("a", "/home/me/desk"), running("b", "/home/me/htv", "\u202Eevil"), { ...running("c", "/tmp"), state: "exited" }] });
  const ui = await renderInto(<TerminalsStatus page={null} />);
  expect(ui.text()).toBe(">_ 2");
  expect(polls()).toHaveLength(1);

  await act(async () => propsOf(byText(ui.container, "button", ">_ 2")).onClick());
  const names = findAll(ui.container, (node) => node.tagName === "li").map((node) => node.textContent);
  expect(names).toEqual(["desk", "[U+202E]evil"]);
  await ui.done();
});

test("choosing one shows its tab and closes the list", async () => {
  fakeDesk({ on: true, terminals: [running("a", "/home/me/desk")] });
  const ui = await renderInto(<TerminalsStatus page={null} />);
  await act(async () => propsOf(byText(ui.container, "button", ">_ 1")).onClick());
  await act(async () => propsOf(byText(ui.container, "button", "desk")).onClick());
  expect(leaves(layout.root).flatMap((leaf) => leaf.tabs.map(itemKey))).toEqual(["terminal:a"]);
  expect(findAll(ui.container, (node) => node.tagName === "li")).toEqual([]);
  await ui.done();
});

test("after a Restart, choosing the terminal opens the tab it already has, not a second one", async () => {
  const saved = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) };
  layout = openTerminal(EMPTY_LAYOUT, "a", "/home/me/desk");
  rememberRestart("a", "b");
  fakeDesk({ on: true, terminals: [running("b", "/home/me/desk")] });
  const ui = await renderInto(<TerminalsStatus page={null} />);
  await act(async () => propsOf(byText(ui.container, "button", ">_ 1")).onClick());
  await act(async () => propsOf(byText(ui.container, "button", "desk")).onClick());
  expect(leaves(layout.root).flatMap((leaf) => leaf.tabs.map(itemKey))).toEqual(["terminal:a"]);
  delete (globalThis as any).localStorage;
  await ui.done();
});

test("choosing a terminal while a page is shown leaves the page and shows it once the panes are back", async () => {
  attachShell(null);
  (globalThis as any).location.hash = "#settings";
  fakeDesk({ on: true, terminals: [running("a", "/home/me/desk")] });
  const ui = await renderInto(<TerminalsStatus page="settings" />);
  await act(async () => propsOf(byText(ui.container, "button", ">_ 1")).onClick());
  await act(async () => propsOf(byText(ui.container, "button", "desk")).onClick());
  expect((globalThis as any).location.hash).toBe("");
  attachShell({ layout: () => layout, change: (next) => void (layout = next), close() {} });
  expect(leaves(layout.root).flatMap((leaf) => leaf.tabs.map(itemKey))).toEqual(["terminal:a"]);
  await ui.done();
});

test("Settings changing the switch makes the item read again, and a program that exits drops the count", async () => {
  const desk = fakeDesk({ on: false, terminals: [running("a", "/home/me/desk")] });
  const ui = await renderInto(<TerminalsStatus page={null} />);
  expect(ui.text()).toBe("");

  desk.on = true;
  await act(async () => void window.dispatchEvent(new Event(GUARD_RAILS_CHANGED)));
  await act(async () => {});
  expect(ui.text()).toBe(">_ 1");

  desk.terminals[0]!.state = "exited";
  await act(async () => polls()[0]!.run());
  expect(ui.text()).toBe("");
  await ui.done();
});

test("a desk that can't be reached leaves the last answer", async () => {
  fakeDesk({ on: true, terminals: [running("a", "/home/me/desk")] });
  const ui = await renderInto(<TerminalsStatus page={null} />);
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  await act(async () => void (await refreshTerminals()));
  expect(ui.text()).toBe(">_ 1");
  await ui.done();
});
