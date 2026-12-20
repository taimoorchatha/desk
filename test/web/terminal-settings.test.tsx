// Settings, Terminal (docs/spec/terminal.md, decisions 7 and 11): the switch
// is written through the guard-rails route, with the spec's warning beside it,
// and switching off asks first while terminals run. Option as Meta is a
// preference in settings.json.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { GUARD_RAILS_CHANGED } from "../../src/web/api.ts";
import { TerminalSection } from "../../src/web/packages/terminal/settings.tsx";
import { refreshTerminals } from "../../src/web/packages/terminal/status.tsx";
import { byText, fakeDesk, findAll, propsOf, renderInto } from "./terminal-opening-kit.ts";

const realFetch = globalThis.fetch;
afterEach(async () => {
  fakeDesk({ on: false });
  await refreshTerminals();
  globalThis.fetch = realFetch;
});

const boxes = (ui: { container: any }) => findAll(ui.container, (node) => node.tagName === "input");
const puts = (desk: ReturnType<typeof fakeDesk>) => desk.sent.filter((sent) => sent.method === "PUT" && sent.path === "/api/guard-rails/terminal").map((sent) => sent.body);
const running = { id: "a", folder: "/home/me/desk", title: "", state: "running" as const };

test("off by default, with the warning beside the switch; turning it on writes only on, and tells the page", async () => {
  const desk = fakeDesk({ on: false });
  let announced = 0;
  const count = () => void announced++;
  globalThis.addEventListener(GUARD_RAILS_CHANGED, count);
  const ui = await renderInto(<TerminalSection isMac={false} />);
  expect(ui.text()).toContain("Runs your login shell outside desk's sandbox, as you, with your files, keys and network.");
  expect(ui.text()).toContain("Whatever you run there, Claude Code included, can do anything you can.");
  // Drawn as the row's warning, which always shows, not as help a reader may skip.
  const warning = findAll(ui.container, (node) => node.attributes?.class === "setting-warning")[0];
  expect(warning.textContent).toStartWith("Runs your login shell outside desk's sandbox");
  expect(propsOf(boxes(ui)[0]).checked).toBe(false);
  expect(boxes(ui)).toHaveLength(1);

  await act(async () => propsOf(boxes(ui)[0]).onChange({ target: { checked: true } }));
  expect(puts(desk)).toEqual([{ on: true }]);
  expect(propsOf(boxes(ui)[0]).checked).toBe(true);
  expect(announced).toBe(1);
  globalThis.removeEventListener(GUARD_RAILS_CHANGED, count);
  await ui.done();
});

test("once on, the dev-mode switch shows and writes inDevMode alone", async () => {
  const desk = fakeDesk({ on: true });
  const ui = await renderInto(<TerminalSection isMac={false} />);
  expect(ui.text()).toContain("Also while desk runs in dev mode");
  await act(async () => propsOf(boxes(ui)[1]).onChange({ target: { checked: true } }));
  expect(puts(desk)).toEqual([{ inDevMode: true }]);
  await ui.done();
});

test("switching off with nothing running writes at once", async () => {
  const desk = fakeDesk({ on: true });
  const ui = await renderInto(<TerminalSection isMac={false} />);
  await act(async () => propsOf(boxes(ui)[0]).onChange({ target: { checked: false } }));
  expect(puts(desk)).toEqual([{ on: false }]);
  await ui.done();
});

test("switching off with a terminal running asks first; No keeps it on, Yes switches off", async () => {
  const desk = fakeDesk({ on: true, terminals: [running] });
  const ui = await renderInto(<TerminalSection isMac={false} />);
  await act(async () => propsOf(boxes(ui)[0]).onChange({ target: { checked: false } }));
  expect(ui.text()).toContain("End 1 running terminal?");
  expect(puts(desk)).toEqual([]);

  await act(async () => propsOf(byText(ui.container, "button", "No")).onClick());
  expect(ui.text()).not.toContain("End 1 running terminal?");
  expect(puts(desk)).toEqual([]);

  await act(async () => propsOf(boxes(ui)[0]).onChange({ target: { checked: false } }));
  await act(async () => propsOf(byText(ui.container, "button", "Yes")).onClick());
  expect(puts(desk)).toEqual([{ on: false }]);
  await ui.done();
});

test("a refused write shows desk's words and the switch stays as it was", async () => {
  fakeDesk({ on: false, refuse: { status: 409, text: "permissions.json changed while you were editing." } });
  const ui = await renderInto(<TerminalSection isMac={false} />);
  await act(async () => propsOf(boxes(ui)[0]).onChange({ target: { checked: true } }));
  expect(ui.text()).toContain("permissions.json changed while you were editing.");
  expect(propsOf(boxes(ui)[0]).checked).toBe(false);
  await ui.done();
});

test("a failed read of the guard rails shows the section's error instead of dropping the section", async () => {
  globalThis.fetch = (async () => new Response("desk answered with an error", { status: 500 })) as unknown as typeof fetch;
  const ui = await renderInto(<TerminalSection isMac={false} />);
  await act(async () => {});
  expect(ui.text()).toContain("Terminal");
  expect(ui.text()).toContain("Can't read the terminal's switch.");
  await ui.done();
});

test("the dev-mode notice names the risk of turning it on", async () => {
  fakeDesk({ on: true });
  const ui = await renderInto(<TerminalSection isMac={false} />);
  expect(ui.text()).toContain("On, a chat's edit under src/web/ is one reload from a shell outside the sandbox.");
  await ui.done();
});

test("a section desk can't read leaves the terminal off and says so, with no switch", async () => {
  fakeDesk({ unreadable: true });
  const ui = await renderInto(<TerminalSection isMac={false} />);
  expect(ui.text()).toContain("desk can't read the terminal's switch");
  expect(boxes(ui)).toEqual([]);
  await ui.done();
});

test("on a Mac, Option as Meta is on, and turning it off writes macOptionIsMeta beside the other terminal keys", async () => {
  const desk = fakeDesk({ on: true, settingsFile: { terminal: { fontSize: 14 }, disabledPackages: ["x"] } });
  const ui = await renderInto(<TerminalSection isMac={true} />);
  const meta = boxes(ui)[2];
  expect(propsOf(meta).checked).toBe(true);
  await act(async () => propsOf(meta).onChange({ target: { checked: false } }));
  const put = desk.sent.find((sent) => sent.method === "PUT" && sent.path === "/api/settings");
  expect(put?.body).toEqual({ settings: { terminal: { fontSize: 14, macOptionIsMeta: false } } });
  expect(propsOf(boxes(ui)[2]).checked).toBe(false);
  await ui.done();
});

test("off a Mac there is no Option switch", async () => {
  const desk = fakeDesk({ on: true });
  const ui = await renderInto(<TerminalSection isMac={false} />);
  expect(ui.text()).not.toContain("Option");
  expect(desk.sent.some((sent) => sent.path === "/api/settings")).toBe(false);
  await ui.done();
});
