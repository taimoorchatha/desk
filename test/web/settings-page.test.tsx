// The Settings page's frame (packages/settings/page.tsx): the grouped list of
// sections, #settings/<id> deep links, and the filter over titles and rows.
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { sectionsOf, showLink } from "../../src/web/packages/settings/page.tsx";
import { SettingRow } from "../../src/web/packages/settings/row.tsx";
import { definePackage, register, unregister } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

const findAll = (node: any, match: (node: any) => boolean, found: any[] = []): any[] => {
  if (match(node)) found.push(node);
  node.childNodes?.forEach((child: any) => findAll(child, match, found));
  return found;
};
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

// The whole App at a hash, with a desk that answers nothing, so each section
// shows only its frame or its error.
async function openSettings(hash: string) {
  globalThis.fetch = (async (_url: string) => new Response("not here", { status: 404 })) as unknown as typeof fetch;
  (globalThis as any).location = { hash, pathname: "/", search: "" };
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container, { onCaughtError() {} });
  await act(async () => root.render(<App store={createStore()} />));
  const nav = () => findAll(dom.container, (node) => node.attributes?.["aria-label"] === "Settings sections")[0];
  const links = () => findAll(nav(), (node) => node.tagName === "a").map((link) => `${link.textContent} -> ${link.attributes.href}`);
  const current = () => findAll(nav(), (node) => node.attributes?.["aria-current"] === "page").map((link) => link.attributes.href);
  // The text of the one pane not hidden.
  const shown = () => findAll(dom.container, (node) => node.attributes?.class === "settings-pane" && !("hidden" in node.attributes)).map((pane) => pane.textContent);
  const goTo = (next: string) =>
    act(async () => {
      location.hash = next;
      window.dispatchEvent(new Event("hashchange"));
    });
  const filter = async (text: string) => {
    const box = findAll(nav(), (node) => node.tagName === "input")[0];
    await act(async () => props(box).onChange({ target: { value: text } }));
    return box;
  };
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  const picker = () => findAll(nav(), (node) => node.tagName === "select")[0];
  const scroller = () => findAll(dom.container, (node) => node.attributes?.class === "settings")[0];
  return { text: () => dom.container.textContent as string, links, current, shown, goTo, filter, picker, scroller, done };
}

test("sections sort by group, keep their order inside one, and a section that names nothing shows under its package", () => {
  const render = () => null;
  const list = [
    { packageId: "a", contribution: { id: "late", title: "Late", group: "Packages", render } },
    { packageId: "b", contribution: { id: "look", title: "Look", group: "General", render } },
    { packageId: "c", contribution: { render } },
    { packageId: "d", contribution: { id: "look", title: "Look again", group: "General", guardRail: true, render } },
    { packageId: "e", contribution: { id: "odd", title: "Odd", group: "Nowhere", render } },
    { packageId: "f", contribution: { id: "no-render", title: "Nothing to draw" } },
  ];
  const sections = sectionsOf(list).map(({ id, title, group, guardRail }) => [id, title, group, guardRail]);
  expect(sections).toEqual([
    ["look", "Look", "General", false],
    ["look-2", "Look again", "General", true],
    ["late", "Late", "Packages", false],
    ["c", "c", "Other", false],
    ["odd", "Odd", "Other", false],
  ]);
});

test("the list links every section to #settings/<id>, groups them, and marks the ones that change a guard rail", async () => {
  const ui = await openSettings("#settings");
  const links = ui.links();
  for (const link of ["Connection -> #settings/connection", "Connectors -> #settings/connectors", "New threads -> #settings/new-threads", "Loaded packages -> #settings/packages"]) expect(links).toContain(link);
  for (const link of ["Guard railsguard rail -> #settings/guard-rails", ".env filesguard rail -> #settings/env-files", "Terminalguard rail -> #settings/terminal", "Work requested by another chatguard rail -> #settings/peers"]) expect(links).toContain(link);
  expect(links).toContain("Appearance -> #settings/appearance");
  expect(links).not.toContain("Appearanceguard rail -> #settings/appearance");
  // General comes first, so plain #settings opens its first section.
  expect(links[0]).toBe("Appearance -> #settings/appearance");
  expect(ui.current()).toEqual(["#settings/appearance"]);
  expect(ui.shown()).toHaveLength(1);
  expect(ui.shown()[0]).toContain("Appearance");
  expect(ui.text()).toContain("Tools and safety");
  await ui.done();
});

test("#settings/<id> opens that section, and a new hash moves to another", async () => {
  const ui = await openSettings("#settings/connection");
  expect(ui.current()).toEqual(["#settings/connection"]);
  expect(ui.shown()[0]).toContain("Change the connection");
  await ui.goTo("#settings/packages");
  expect(ui.current()).toEqual(["#settings/packages"]);
  expect(ui.shown()[0]).toContain("Loaded packages");
  // An id no section has opens the first one rather than an empty page.
  await ui.goTo("#settings/nothing-here");
  expect(ui.current()).toEqual(["#settings/appearance"]);
  await ui.done();
});

// The list and the sections share one scroller, so without this a section
// opens as far down as the last one was read.
test("choosing another section scrolls back to the top, and choosing the same one doesn't", async () => {
  const ui = await openSettings("#settings/new-threads");
  ui.scroller().scrollTop = 2318;
  await ui.goTo("#settings/new-threads");
  expect(ui.scroller().scrollTop).toBe(2318);
  await ui.goTo("#settings/guard-rails");
  expect(ui.scroller().scrollTop).toBe(0);
  await ui.done();
});

// docs/spec/mobile.md decision 16: on a narrow screen, settings.css shows this
// select instead of the list and the filter.
test("the select offers every section under its group, marks guard rails, and opens the one chosen", async () => {
  const ui = await openSettings("#settings/connection");
  try {
    const groups = findAll(ui.picker(), (node) => node.tagName === "optgroup");
    expect(groups.map((group) => group.attributes.label)).toEqual(["General", "Models", "Chats", "Tools and safety", "Data", "Packages"]);
    const options = () => findAll(ui.picker(), (node) => node.tagName === "option").map((option) => option.textContent);
    expect(options()).toContain("Connection");
    expect(options()).toContain("Guard rails (guard rail)");
    expect(props(ui.picker()).value).toBe("connection");
    // The filter narrows only the list, so the chosen section stays an option.
    await ui.filter(".env");
    expect(options()).toContain("Connection");
    await act(async () => props(ui.picker()).onChange({ target: { value: "guard-rails" } }));
    expect(location.hash).toBe("#settings/guard-rails");
  } finally {
    await ui.done();
  }
});

// A deep link to a late section: the list, which scrolls on its own, brings its
// link into view, and nothing else moves (scrollIntoView would scroll the section too).
test("the chosen link is centred in the list only when it is out of sight, and only the list moves", () => {
  const list = { scrollTop: 0, clientHeight: 776 };
  const link = { offsetTop: 900, offsetHeight: 30, closest: () => list, scrollIntoView: () => expect.unreachable() };
  showLink(link as any);
  expect(list.scrollTop).toBe(900 - 388);
  // A link already in sight, as when the owner clicks one, leaves the list where it is.
  link.offsetTop = 600;
  showLink(link as any);
  expect(list.scrollTop).toBe(512);
});

test("the filter narrows the list by section title and by row label, and Enter opens the first match", async () => {
  const Rows = () => (
    <section className="settings-section">
      <h2>Test rows</h2>
      <SettingRow label="Frobnicate the widgets">
        <input type="checkbox" checked={false} onChange={() => {}} />
      </SettingRow>
    </section>
  );
  register(definePackage({ id: "test-rows", slots: { "settings.section": { id: "test-rows", title: "Test rows", group: "Data", render: Rows } } }));
  const ui = await openSettings("#settings");
  try {
    await ui.filter(".ENV");
    expect(ui.links()).toEqual([".env filesguard rail -> #settings/env-files"]);
    // A row's label finds its section, though the section's title doesn't match.
    const box = await ui.filter("frobnicate");
    expect(ui.links()).toEqual(["Test rows -> #settings/test-rows"]);
    expect(ui.text()).not.toContain("Tools and safety");
    await act(async () => props(box).onKeyDown({ key: "Enter" }));
    expect(location.hash).toBe("#settings/test-rows");
    await ui.filter("no such setting");
    expect(ui.links()).toEqual([]);
    expect(ui.text()).toContain("No section matches.");
    await ui.filter("");
    expect(ui.links().length).toBeGreaterThan(10);
  } finally {
    await ui.done();
    unregister("test-rows");
  }
});

test("a row draws its label, help and a guard rail's warning as text beside its control, never in a hover title", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const html = renderToStaticMarkup(
    <SettingRow label="Let me open terminals" help="Shown under the label." warning="Runs outside the sandbox.">
      <input type="checkbox" />
    </SettingRow>,
  );
  expect(html).toBe(
    '<div class="setting-row"><label class="setting-main"><span class="setting-label">Let me open terminals</span><input type="checkbox"/></label>' +
      '<p class="setting-help">Shown under the label.</p><p class="setting-warning">Runs outside the sandbox.</p></div>',
  );
});

// Plain #settings opens the first section, so a link that names a section must
// carry its id, or it lands on Appearance.
test("every link into Settings that names a section carries that section's id", async () => {
  const contributions = builtinPackages.flatMap((pkg) => [pkg.slots?.["settings.section"] ?? []].flat().map((contribution) => ({ packageId: pkg.id, contribution })));
  const ids = sectionsOf(contributions as any).map((section) => section.id);
  const src = join(import.meta.dir, "../../src");
  const wrong: string[] = [];
  for await (const path of new Bun.Glob("**/*.{ts,tsx}").scan(src)) {
    const text = await Bun.file(join(src, path)).text();
    for (const [, words] of text.matchAll(/href="#settings">([^<]*)</g)) if (words !== "Settings") wrong.push(`${path}: ${words}`);
    for (const [, id] of text.matchAll(/#settings\/([a-z-]+)/g)) if (!ids.includes(id!)) wrong.push(`${path}: no section ${id}`);
  }
  expect(wrong).toEqual([]);
});
