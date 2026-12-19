// Settings → Guard rails in the browser. The rows are the real ones
// src/permissions/guard-rails.ts builds from a permissions.json in a temp
// folder, so the page is tested against the server's own schema.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { config } from "../../src/config.ts";
import { createEnvFileRoutes } from "../../src/http/env-files.ts";
import { createGuardRailRoutes } from "../../src/http/guard-rails.ts";
import { guardRailState, type GuardRail } from "../../src/permissions/guard-rails.ts";
import { App } from "../../src/web/app.tsx";
import { envFiles, EnvFilesMark, EnvFilesSetting, reloadEnvSwitches } from "../../src/web/packages/env-files/index.tsx";
import { LoosenedBadge } from "../../src/web/packages/guard-rails/badge.tsx";
import { guardRails } from "../../src/web/packages/guard-rails/index.ts";
import { GuardRailsSection } from "../../src/web/packages/guard-rails/section.tsx";
import { reloadGuardRails } from "../../src/web/packages/guard-rails/state.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { PeerSetting } from "../../src/web/packages/peers/settings.tsx";
import { register, unregister } from "../../src/web/slots.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const shell = { unsandboxed: config.unsandboxed, readable: config.readable, hide: config.hide };
const realFetch = globalThis.fetch;
const networkAllow = { tool: "run_command", match: "network", effect: "allow" };
let home: string;
let file: string;
// The browser tab's part in a Restore: what it keeps across a page load, and
// how many loads the page asked for.
let tab: { kept: Map<string, string>; reloads: number };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-rails-web-"));
  file = join(home, "permissions.json");
  Object.assign(config, { unsandboxed: false, readable: [], hide: [] });
  const kept = new Map<string, string>();
  tab = { kept, reloads: 0 };
  const sessionStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) };
  Object.assign(globalThis, { sessionStorage, location: { hash: "#settings", reload: () => (tab.reloads += 1) } });
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).sessionStorage;
  Object.assign(config, shell);
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
});
// The package keeps one copy of the rows for the whole page. Other test
// files share this process, so none is left behind for them.
afterAll(async () => {
  serve({ rails: [], versions: [] });
  await reloadGuardRails();
  globalThis.fetch = realFetch;
});

function railsFor(permissions?: unknown): GuardRail[] {
  if (permissions) writeFileSync(file, JSON.stringify(permissions));
  return guardRailState({ permissionsFile: file, settingsFile: join(home, "settings.json") });
}

// A fake desk. It answers with what the test set last, where a string is a
// refusal in those words and a promise is an answer still on its way, and
// records each request.
function serve(first: unknown) {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  let answer = first;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const said = await answer;
    return typeof said === "string" ? new Response(said, { status: 409 }) : Response.json(said);
  }) as typeof fetch;
  return { requests, answerWith: (next: unknown) => (answer = next) };
}

async function render(node: ReactNode) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(node));
  const all = (tag: string) => {
    const found: any[] = [];
    const walk = (each: any) => {
      if (each.tagName === tag) found.push(each);
      each.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  const show = (next: ReactNode) => act(async () => root.render(next));
  return { text: () => dom.container.textContent as string, all, show, done };
}

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const rowTexts = (ui: { all(tag: string): any[] }) => ui.all("li").map((row) => row.textContent as string);

type Ui = { all(tag: string): any[] };
// The saved versions are the section's last list. A spot on the page is a
// row's place in it and a button's place in the row, whatever is drawn there.
const versionRows = (ui: Ui) => ui.all("ul").at(-1).childNodes as any[];
const buttonAt = (ui: Ui, row: number, place: number) => versionRows(ui)[row].childNodes.filter((each: any) => each.tagName === "button")[place];
const posts = (server: { requests: { method: string; body?: unknown }[] }) => server.requests.filter((each) => each.method === "POST").map((each) => each.body);
// A click as a browser delivers it: a button that is switched off gets none.
// The handler isn't awaited, so desk's answer may still be on its way.
async function click(button: any) {
  await act(async () => {
    if (!props(button).disabled) void props(button).onClick();
  });
}

test("Settings lists every guard rail with its state, where it comes from and how to change it", async () => {
  const rails = railsFor({ rules: [networkAllow] });
  serve({ rails, versions: [] });
  const ui = await render(<GuardRailsSection />);
  const rows = rowTexts(ui);
  expect(rails.length).toBeGreaterThan(20);
  expect(rows).toHaveLength(rails.length);
  for (const rail of rails) {
    const row = rows.find((each) => each.startsWith(`${rail.title} `))!;
    expect(row).toContain(rail.detail);
    expect(row).toContain(rail.howToChange);
    if (rail.state !== "fixed") expect(row).toContain(`Set by ${rail.source}.`);
  }
  const network = rows.find((each) => each.startsWith("Network for commands and the browser loosened"))!;
  expect(network).toContain(`Set by ${file}, rule 1 ${JSON.stringify(networkAllow)}.`);
  expect(rows.some((each) => each.startsWith("Steps in one reply as shipped"))).toBe(true);
  await ui.done();
});

test("a fixed guard rail says it is fixed and why, and offers no way to change it", async () => {
  serve({ rails: railsFor(), versions: [] });
  const ui = await render(<GuardRailsSection />);
  const reasons = {
    "Who counts as you": "They decide who the owner is, so loosening them would let someone else loosen everything here.",
    "Security headers": "Every answer from desk's routes carries the no-framing header, nosniff and no-store, refusals included. The page itself holds no data and is served without them, so it refuses to run inside a frame, so another page can't show desk under a click of its own, and it carries a Content-Security-Policy in a tag: scripts, styles, images and connections only from desk's own address, no plugins, no forms. One exception, until xterm.js fixes it: style elements written inside the page are allowed, because the terminal's renderer draws its colours with them; style attributes and scripts stay locked. In dev mode a script edit reloads the whole page instead of swapping in place, because Bun's hot reload loads updates from an address the policy blocks, and Bun's own inline script, which tells its dev server a tab is hidden, is blocked.",
    "A chat folder that became a link": "because a link can point anywhere",
    "YOLO without the sandbox": "the sandbox is the only thing between YOLO and the rest of this machine",
  };
  expect(ui.text()).toContain("Fixed in this version");
  for (const [title, reason] of Object.entries(reasons)) {
    const row = rowTexts(ui).find((each) => each.startsWith(`${title} fixed`))!;
    expect(row).toContain(reason);
    expect(row).toContain("No switch in v0.1.");
    expect(row).not.toContain("To change it:");
  }
  await ui.done();
});

test("a rule's own words show as text, never as HTML", async () => {
  const rule = { tool: "run_command", match: "<img src=x onerror=alert(1)>", effect: "ask" };
  serve({ rails: railsFor({ rules: [rule] }), versions: [] });
  await reloadGuardRails();
  const html = renderToStaticMarkup(<GuardRailsSection />);
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(html).not.toContain("<img");
});

test("a read desk refuses shows its words, and the rows from before stay", async () => {
  const server = serve({ rails: railsFor(), versions: [] });
  const ui = await render(<GuardRailsSection />);
  server.answerWith("permissions.json is locked");
  await act(async () => reloadGuardRails());
  expect(ui.text()).toContain("permissions.json is locked");
  expect(rowTexts(ui).length).toBeGreaterThan(20);
  // An answer of another shape is refused too, and never drawn.
  server.answerWith({ llm: "fake" });
  await act(async () => reloadGuardRails());
  expect(ui.text()).toContain("desk's answer didn't list its guard rails.");
  expect(rowTexts(ui).length).toBeGreaterThan(20);
  await ui.done();
});

test("Restore asks first; the yes posts the chosen version's stamp and loads the page again", async () => {
  const versions = ["2026-12-16T10:00:00.000Z", "2026-12-15T09:00:00.000Z"];
  const server = serve({ rails: railsFor({ rules: [networkAllow] }), versions });
  const ui = await render(<GuardRailsSection />);
  expect(ui.text()).toContain("Network for commands and the browser loosened");
  expect(ui.all("button").filter((button) => button.textContent === "Restore")).toHaveLength(2);

  server.answerWith({ rails: railsFor({ rules: [] }), versions: ["2026-12-16T11:00:00.000Z", ...versions] });
  await click(buttonAt(ui, 1, 0));
  expect(versionRows(ui)[1].textContent).toContain(`${versions[1]} Restore Replace permissions.json with this version?`);
  expect(posts(server)).toEqual([]);
  // Cancel leaves the file alone and takes the question away.
  await click(buttonAt(ui, 1, 2));
  expect(ui.text()).not.toContain("Replace permissions.json");
  await click(buttonAt(ui, 1, 0));
  await click(buttonAt(ui, 1, 1));
  expect(server.requests.at(-1)).toEqual({ method: "POST", url: "/api/guard-rails/restore", body: { stamp: versions[1] } });
  expect(tab.reloads).toBe(1);
  // The loaded page reads the file again. The file as it was before the
  // restore is now a version too, and the notice sits under the list.
  await ui.show(null);
  await ui.show(<GuardRailsSection />);
  expect(ui.text()).toContain("Network for commands and the browser as shipped");
  expect(versionRows(ui)[0].textContent).toContain("2026-12-16T11:00:00.000Z");
  expect(ui.text().endsWith(`Restored the version from ${versions[1]}.`)).toBe(true);
  // The notice is for that one load: the next has nothing to say.
  await ui.show(null);
  await ui.show(<GuardRailsSection />);
  expect(ui.text()).not.toContain("Restored the version");

  // A refusal shows in the row that asked: nothing was restored, and the page stays.
  server.answerWith("Nothing was written, because the result would not load");
  await click(buttonAt(ui, 1, 0));
  await click(buttonAt(ui, 1, 1));
  expect(versionRows(ui)[1].textContent).toContain("Nothing was written, because the result would not load");
  expect(tab.reloads).toBe(1);
  expect(tab.kept.size).toBe(0);
  await ui.done();
});

test("two clicks on the same spot never restore a version the owner didn't choose", async () => {
  const versions = ["2026-12-16T10:00:00.000Z", "2026-12-15T09:00:00.000Z", "2026-12-14T08:00:00.000Z"];
  const server = serve({ rails: railsFor(), versions });
  const ui = await render(<GuardRailsSection />);
  const afterRestore = { rails: railsFor(), versions: ["2026-12-16T11:00:00.000Z", ...versions] };
  server.answerWith(afterRestore);

  // A double-click on Restore: the second click lands on what the first drew there.
  await click(buttonAt(ui, 1, 0));
  await click(buttonAt(ui, 1, 0));
  expect(posts(server)).toEqual([]);
  expect(versionRows(ui).map((row) => row.textContent.includes("Replace permissions.json"))).toEqual([false, true, false]);

  // A double-click on the yes: one restore, of the version beside it. The
  // second click lands on the page still waiting to load again, or on the
  // loaded one, where each row has moved down and another version is there.
  await click(buttonAt(ui, 1, 1));
  await click(buttonAt(ui, 1, 1));
  await ui.show(null);
  await ui.show(<GuardRailsSection />);
  await click(buttonAt(ui, 1, 0));
  expect(posts(server)).toEqual([{ stamp: versions[1] }]);
  await ui.done();
});

test("while desk is restoring a version, a second restore is refused", async () => {
  const versions = ["2026-12-16T10:00:00.000Z", "2026-12-15T09:00:00.000Z"];
  const server = serve({ rails: railsFor(), versions });
  const ui = await render(<GuardRailsSection />);
  let answerRestore: (answer: unknown) => void = () => {};
  server.answerWith(new Promise((answered) => (answerRestore = answered)));
  await click(buttonAt(ui, 0, 0));
  await click(buttonAt(ui, 0, 1));
  expect(posts(server)).toEqual([{ stamp: versions[0] }]);

  const listed = versionRows(ui).flatMap((row) => row.childNodes.filter((each: any) => each.tagName === "button"));
  expect(listed.map((button) => props(button).disabled)).toEqual([true, true, true, true]);
  // Even a click that got past the switched-off button restores nothing more.
  await act(async () => void props(buttonAt(ui, 0, 1)).onClick());
  expect(posts(server)).toEqual([{ stamp: versions[0] }]);

  // Once desk has answered, the list stays off until the page loads again.
  await act(async () => answerRestore({ rails: railsFor(), versions: ["2026-12-16T11:00:00.000Z", ...versions] }));
  expect(tab.reloads).toBe(1);
  expect(props(buttonAt(ui, 1, 0)).disabled).toBe(true);
  await ui.done();
});

test("a Restore that turns .env reading back on shows in the chat's mark and the .env switch", async () => {
  // The real routes on a temp permissions.json, behind the page's fetch.
  const guard = { check: () => null } as any;
  const routes: Record<string, any> = {
    ...createGuardRailRoutes({ guard, permissionsFile: file, settingsFile: join(home, "settings.json") }),
    ...createEnvFileRoutes({ guard, permissionsFile: file }),
  };
  globalThis.fetch = (async (url: string, init?: RequestInit) =>
    routes[url][init?.method ?? "GET"](new Request(`http://127.0.0.1${url}`, init), {})) as typeof fetch;
  const put = (on: boolean) => fetch("/api/settings/env-files", { method: "PUT", body: JSON.stringify({ workspace: "/w1", on }) });
  // The owner turned it on and off again: the newest version is the file with it on.
  writeFileSync(file, JSON.stringify({ rules: [] }));
  await put(true);
  await put(false);
  // env-files reads its switches once per page load, so a load reads them again.
  (location as any).reload = () => void reloadEnvSwitches();
  await reloadEnvSwitches();

  const store = createStore();
  const data = { title: "a", model: "m", effort: "medium", system: "s", workspace: "/w1" };
  store.apply({ type: "event", event: { id: "e1", origin: "n", originSeq: 1, thread: "a", type: "thread.created", v: 1, at: "1", epoch: 0, data, cursor: 1 } as any });
  const ui = await render(
    <StoreContext.Provider value={store}>
      <span>[mark:<EnvFilesMark thread="a" />]</span>
      <EnvFilesSetting />
      <GuardRailsSection />
    </StoreContext.Provider>,
  );
  expect(ui.text()).toContain("[mark:]");
  expect(props(ui.all("input")[0]).checked).toBe(false);

  await click(buttonAt(ui, 0, 0));
  await click(buttonAt(ui, 0, 1));
  await act(async () => {});
  expect(JSON.parse(readFileSync(file, "utf8")).readEnvFiles).toEqual({ "/w1": true });
  expect(ui.text()).toContain("[mark:reads .env]");
  expect(props(ui.all("input")[0]).checked).toBe(true);
  await ui.done();
  // env-files keeps one copy for the page too: none is left for other files.
  serve({});
  await reloadEnvSwitches();
});

test("the .env and peers rows link to those sections, found by the headings they really draw", async () => {
  serve({ rails: railsFor(), versions: [] });
  const ui = await render(<GuardRailsSection />);
  const scrolled: string[] = [];
  const heading = (text: string) => ({ textContent: text, scrollIntoView: () => scrolled.push(text) });
  const asked: string[] = [];
  (document as any).querySelectorAll = (selector: string) => {
    asked.push(selector);
    return [heading("Packages"), heading(".env files"), heading("Work requested by another chat")];
  };
  const links = ui.all("button").filter((button) => button.textContent.startsWith("Go to "));
  expect(links.map((link) => link.textContent)).toEqual(["Go to .env files", "Go to Work requested by another chat"]);
  for (const link of links) await act(async () => props(link).onClick());
  expect(scrolled).toEqual([".env files", "Work requested by another chat"]);
  expect(asked[0]).toBe(".settings-section h2");
  await ui.done();

  // A renamed heading in either package fails here, not silently in the page.
  const inStore = (node: ReactNode) => <StoreContext.Provider value={createStore()}>{node}</StoreContext.Provider>;
  expect(renderToStaticMarkup(inStore(<EnvFilesSetting />))).toContain("<h2>.env files</h2>");
  expect(renderToStaticMarkup(inStore(<PeerSetting />))).toContain("<h2>Work requested by another chat</h2>");

  // With the .env package off there is no section to go to, so no link.
  unregister("env-files");
  try {
    const html = renderToStaticMarkup(<GuardRailsSection />);
    expect(html).not.toContain("Go to .env files");
    expect(html).toContain("Go to Work requested by another chat");
  } finally {
    register(envFiles);
  }
});

test("the section is on the Settings page, from a package that can be turned off", () => {
  expect(builtinPackages.map((each) => each.id)).toContain("guard-rails");
  (globalThis as any).location = { hash: "#settings" };
  const page = () => renderToStaticMarkup(<App store={createStore()} />);
  expect(page()).toContain("<h2>Guard rails</h2>");
  unregister("guard-rails");
  try {
    expect(page()).not.toContain("Guard rails");
  } finally {
    register(guardRails);
  }
});

const badge = (page: string | null) => <LoosenedBadge store={createStore()} status={null} page={page} />;

test("with every guard rail as shipped, no badge shows", async () => {
  serve({ rails: railsFor(), versions: [] });
  const ui = await render(badge(null));
  expect(ui.text()).toBe("");
  await ui.done();
});

test("each loosened guard rail counts in the badge, and a tightened one doesn't", async () => {
  const server = serve({ rails: railsFor(), versions: [] });
  const ui = await render(badge(null));
  const permissions: Record<string, unknown> = { rules: [{ tool: "run_command", match: "rm *", effect: "deny" }] };
  const steps = [
    () => (permissions.rules = [networkAllow]),
    () => (permissions.readEnvFiles = { "/w1": true }),
    () => (permissions.peers = { mode: "own_rules" }),
    () => (permissions.limits = { replySteps: 200 }),
    () => (config.readable = ["/extra"]),
    () => (config.unsandboxed = true),
  ];
  for (const [i, loosen] of steps.entries()) {
    server.answerWith({ rails: railsFor(permissions), versions: [] });
    await act(async () => reloadGuardRails());
    expect(ui.text()).toBe(i === 0 ? "" : `Guard rails loosened: ${i}. See which, and how to change each`);
    loosen();
  }
  server.answerWith({ rails: railsFor(permissions), versions: [] });
  await act(async () => reloadGuardRails());
  expect(ui.text()).toContain("Guard rails loosened: 6.");
  expect(ui.all("div")[1].attributes.title).toContain("Network for commands and the browser; ");
  await ui.done();
});

test("the badge reads again when the page changes and when the owner comes back to the tab", async () => {
  const server = serve({ rails: railsFor(), versions: [] });
  const ui = await render(badge(null));
  expect(server.requests).toEqual([{ method: "GET", url: "/api/guard-rails", body: undefined }]);
  expect(ui.text()).toBe("");
  // A switch flipped in Settings shows once the owner leaves that page.
  server.answerWith({ rails: railsFor({ rules: [], peers: { mode: "own_rules" } }), versions: [] });
  await ui.show(badge("settings"));
  expect(server.requests).toHaveLength(2);
  expect(ui.text()).toContain("Guard rails loosened: 1.");
  // A hand edit of permissions.json shows when the owner is back from the editor.
  server.answerWith({ rails: railsFor({ rules: [networkAllow], peers: { mode: "own_rules" } }), versions: [] });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(ui.text()).toContain("Guard rails loosened: 2.");
  await ui.done();
});

test("Check again shows a switch flipped in another section without leaving Settings", async () => {
  const server = serve({ rails: railsFor(), versions: [] });
  const ui = await render(<GuardRailsSection />);
  server.answerWith({ rails: railsFor({ rules: [], readEnvFiles: { "/w1": true } }), versions: [] });
  expect(ui.text()).toContain(".env files hidden from tools and commands as shipped");
  const again = ui.all("button").find((button) => button.textContent === "Check again");
  await act(async () => props(again).onClick());
  expect(ui.text()).toContain(".env files hidden from tools and commands loosened");
  await ui.done();
});

test("the badge's link lands on the Guard rails section, at once or as Settings opens", async () => {
  serve({ rails: railsFor({ rules: [networkAllow] }), versions: [] });
  const ui = await render(badge(null));
  const link = () => ui.all("a")[0];
  expect(link().attributes.href).toBe("#settings");
  const scrolled: string[] = [];
  const element = Object.getPrototypeOf(link());
  const realScroll = element.scrollIntoView;
  element.scrollIntoView = function (this: any) {
    scrolled.push(this.tagName);
  };
  try {
    // From a chat the section isn't drawn yet, so it shows itself as it mounts.
    await act(async () => props(link()).onClick());
    expect(scrolled).toEqual([]);
    await ui.show(<>{badge("settings")}<GuardRailsSection /></>);
    expect(scrolled).toEqual(["section"]);
    // On the Settings page already, the click scrolls to it.
    await act(async () => props(link()).onClick());
    expect(scrolled).toEqual(["section", "section"]);
  } finally {
    element.scrollIntoView = realScroll;
  }
  await ui.done();
});

test("the badge is one of desk's own banners: the app shows it above a chat", async () => {
  const rails = railsFor({ rules: [networkAllow] });
  const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { kind: "seatbelt" } };
  globalThis.fetch = (async (url: string) => Response.json(url === "/api/guard-rails" ? { rails, versions: [] } : status)) as typeof fetch;
  Object.assign(globalThis, { location: { hash: "", pathname: "/", search: "" }, history: { replaceState() {} } });
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  try {
    const ui = await render(<App store={createStore()} />);
    expect(ui.text()).toContain("Guard rails loosened: 1.");
    await ui.done();
  } finally {
    delete (globalThis as any).history;
    delete (globalThis as any).matchMedia;
  }
});
