import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { switchPackage, unregisterDisabledPackages } from "../../src/web/disabled-packages.ts";
import { refreshModels } from "../../src/web/models.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { saveMode } from "../../src/web/packages/panes/mode.ts";
import { panes } from "../../src/web/packages/panes/shell.tsx";
import { AppearanceSection } from "../../src/web/packages/settings/appearance.tsx";
import { NewThreadDefaults } from "../../src/web/packages/settings/defaults.tsx";
import { PackagesSection } from "../../src/web/packages/settings/packages.tsx";
import { definePackage, failedPackages, putBack, register, registeredIds, registerPackages, unregister } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const MODELS = [
  { id: "opus", name: "Opus", contextWindow: 1, efforts: ["low", "high", "max"] },
  { id: "plain", name: "Plain", contextWindow: 1, efforts: [] },
];
const EFFECTIVE = { model: "opus", effort: "high", efforts: {}, workspace: "/home/me", title: "New thread", system: "Be brief." };

const realFetch = globalThis.fetch;
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

// A fake server for /api/settings: it records each request and answers with
// whatever the test set last, naming two built-in tools unless it says otherwise.
function fakeServer(first: object) {
  const requests: { method: string; url: string; body?: any }[] = [];
  let answer: object = first;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/models") return Response.json(MODELS);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init?.method ?? "GET", url, body });
    return Response.json({ tools: ["read_file", "run_command"], ...answer });
  }) as typeof fetch;
  return { requests, answerWith: (next: object) => (answer = next) };
}

async function renderSection(Section = NewThreadDefaults) {
  await refreshModels();
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<Section />));
  const find = (tag: string) => {
    const found: any[] = [];
    const walk = (node: any) => {
      if (node.tagName === tag) found.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, find, props, done };
}

test("the Settings page shows the New threads section", () => {
  (globalThis as any).location = { hash: "#settings" };
  const html = renderToStaticMarkup(<App store={createStore()} />);
  expect(html).toContain("<h2>New threads</h2>");
});

test("Save sends the defaults, drops an emptied field, and leaves unswitched lists to the file", async () => {
  const file = { defaults: { model: "opus", title: "Scratch" }, disabledTools: ["x"] };
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file, problem: null, versions: [] });
  const ui = await renderSection();
  const [effort] = ui.find("select");
  expect(ui.find("button")[0].attributes["aria-label"]).toBe("Model: Opus");
  expect(ui.props(effort).value).toBe("");
  const [workspace, title] = ui.find("input").filter((input) => ui.props(input).type !== "checkbox");
  // A field the file leaves unset shows what applies instead; a set one doesn't.
  expect(ui.props(workspace).placeholder).toBe("/home/me");
  expect(ui.props(title).placeholder).toBe("");
  await act(async () => ui.props(effort).onChange({ target: { value: "low" } }));
  await act(async () => ui.props(title).onChange({ target: { value: "" } }));
  await act(async () => ui.props(workspace).onChange({ target: { value: "/code" } }));
  server.answerWith({ effective: { defaults: EFFECTIVE }, file: { defaults: { model: "opus" } }, problem: null, versions: ["2026-12-16T10:00:00Z"] });
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  expect(ui.text()).not.toContain("Saved.");
  await act(async () => ui.props(save).onClick());
  expect(ui.text()).toContain("2026-12-16T10:00:00Z");
  expect(ui.text()).toContain("Saved. New threads start with these.");
  // The next change clears it, so it never claims an unsaved edit was saved.
  await act(async () => ui.props(workspace).onChange({ target: { value: "/code2" } }));
  expect(ui.text()).not.toContain("Saved.");
  await ui.done();
  const sent = { settings: { defaults: { model: "opus", effort: "low", workspace: "/code" } } };
  // The model picker asks for the providers once per page, so whether this
  // test sees that ask depends on the tests run before it in the process.
  const settingsRequests = server.requests.filter((request) => request.url === "/api/settings");
  expect(settingsRequests).toEqual([
    { method: "GET", url: "/api/settings", body: undefined },
    { method: "PUT", url: "/api/settings", body: sent },
  ]);
});

test("the last-model switch is on unless the file turns it off, and saves with Save", async () => {
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: { defaults: {} }, problem: null, versions: [] });
  const ui = await renderSection();
  const follow = ui.find("input").find((input) => input.parentNode.textContent.trim() === "New chats use the model you last picked");
  expect(ui.props(follow).checked).toBe(true);
  await act(async () => ui.props(follow).onChange({ target: { checked: false } }));
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  await act(async () => ui.props(save).onClick());
  await ui.done();
  expect(server.requests[1]?.body).toEqual({ settings: { defaults: { followLastModel: false } } });
});

test("an effort per model offers only that model's levels, and a model without levels gets none", async () => {
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: null, problem: null, versions: [] });
  const ui = await renderSection();
  const selects = ui.find("select");
  // The default effort, then one select for Opus only.
  expect(selects).toHaveLength(2);
  expect(ui.text()).toContain("Effort for Opus");
  expect(ui.text()).not.toContain("Effort for Plain");
  const options = ui.props(selects[1]).children[1].map((option: any) => option.props.value);
  expect(options).toEqual(["low", "high", "max"]);
  await act(async () => ui.props(selects[1]).onChange({ target: { value: "max" } }));
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  await act(async () => ui.props(save).onClick());
  await ui.done();
  expect(server.requests[1]?.body).toEqual({ settings: { defaults: { efforts: { opus: "max" } } } });
});

test("tool switches save with Save, and Settings, threads and guard rails are never offered", async () => {
  register(definePackage({ id: "test-on" }));
  const file = { disabledTools: ["run_command"], disabledPackages: ["test-off"] };
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file, problem: null, versions: [] });
  const ui = await renderSection();
  const switches = ui.find("input").filter((input) => ui.props(input).type === "checkbox");
  const named = (name: string) => switches.find((input) => input.parentNode.textContent.trim() === name);
  expect(ui.props(named("read_file")).checked).toBe(true);
  expect(ui.props(named("run_command")).checked).toBe(false);
  expect(ui.props(named("test-on")).checked).toBe(true);
  // Off in the file, so not registered, yet still offered to turn back on.
  expect(ui.props(named("test-off")).checked).toBe(false);
  // Without these the owner couldn't get back here, or see a loosened guard rail.
  for (const id of ["settings", "threads", "guard-rails", "env-files", "yolo"]) expect(named(id)).toBeUndefined();
  expect(ui.text()).toContain("Settings is always at /#settings.");
  await act(async () => ui.props(named("read_file")).onChange({ target: { checked: false } }));
  await act(async () => ui.props(named("run_command")).onChange({ target: { checked: true } }));
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  await act(async () => ui.props(save).onClick());
  await ui.done();
  unregister("test-on");
  expect(server.requests[1]?.body).toEqual({ settings: { defaults: {}, disabledTools: ["read_file"] } });
});

// The switch saves the list and takes effect on this page with no reload,
// both ways, and the page's checkbox follows the registry.
test("a package switch saves at once, applies with no reload, and Save doesn't send it again", async () => {
  register(definePackage({ id: "test-on" }));
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: { disabledPackages: ["other-tab"] }, problem: null, versions: [] });
  const ui = await renderSection();
  const box = () => ui.find("input").find((input) => input.parentNode.textContent.trim() === "test-on");
  await act(async () => ui.props(box()).onChange({ target: { checked: false } }));
  expect(registeredIds()).not.toContain("test-on");
  expect(ui.props(box()).checked).toBe(false);
  // The file as another tab left it is read just before the write, and kept.
  expect(server.requests.at(-1)?.body).toEqual({ settings: { disabledPackages: ["other-tab", "test-on"] } });
  server.answerWith({ effective: { defaults: EFFECTIVE }, file: { disabledPackages: ["other-tab", "test-on"] }, problem: null, versions: [] });
  await act(async () => ui.props(box()).onChange({ target: { checked: true } }));
  expect(registeredIds()).toContain("test-on");
  expect(ui.props(box()).checked).toBe(true);
  expect(server.requests.at(-1)?.body).toEqual({ settings: { disabledPackages: ["other-tab"] } });
  await ui.done();
  unregister("test-on");
});

test("a package switch the file refuses changes nothing on the page and says why", async () => {
  register(definePackage({ id: "test-on" }));
  globalThis.fetch = (async (_url: string, init?: RequestInit) => (init?.method === "PUT" ? new Response("settings.json is read-only", { status: 500 }) : Response.json({ file: {} }))) as unknown as typeof fetch;
  try {
    await expect(switchPackage("test-on", false)).rejects.toThrow("settings.json is read-only");
    expect(registeredIds()).toContain("test-on");
  } finally {
    unregister("test-on");
  }
});

test("two package switches that overlap both reach the file, and a failed one doesn't block the next", async () => {
  register(definePackage({ id: "test-a" }));
  register(definePackage({ id: "test-b" }));
  const dom = installDom();
  let file: string[] = [];
  let failNext = false;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (init?.method !== "PUT") return Response.json({ file: { disabledPackages: file } });
    if (failNext) return new Response("read-only", { status: 500 });
    file = JSON.parse(String(init.body)).settings.disabledPackages;
    return Response.json({});
  }) as unknown as typeof fetch;
  try {
    await Promise.all([switchPackage("test-a", false), switchPackage("test-b", false)]);
    expect(file.sort()).toEqual(["test-a", "test-b"]);
    failNext = true;
    await expect(switchPackage("test-a", true)).rejects.toThrow("read-only");
    failNext = false;
    await switchPackage("test-a", true);
    expect(file).toEqual(["test-b"]);
  } finally {
    dom.uninstall();
    unregister("test-a");
    unregister("test-b");
  }
});

test("the guard-rail packages, Settings and threads can't be switched", async () => {
  for (const id of ["guard-rails", "env-files", "yolo", "settings", "threads"]) await expect(switchPackage(id, false)).rejects.toThrow("can't be turned off");
  expect(registeredIds()).toContain("guard-rails");
});

// Another tab saved, or the owner edited the file, after this page loaded: the
// server keeps each list the body leaves out, so the tools stay off.
test("a page loaded before the file changed sends only the list the owner switched", async () => {
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: { disabledTools: [], disabledPackages: [] }, problem: null, versions: [] });
  const ui = await renderSection();
  const switches = ui.find("input").filter((input) => ui.props(input).type === "checkbox");
  const readFile = switches.find((input) => input.parentNode.textContent.trim() === "read_file");
  await act(async () => ui.props(readFile).onChange({ target: { checked: false } }));
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  await act(async () => ui.props(save).onClick());
  await ui.done();
  expect(server.requests[1]?.body).toEqual({ settings: { defaults: {}, disabledTools: ["read_file"] } });
});

test("a package the file turns off is unregistered, and a desk that can't answer leaves every one on", async () => {
  const answers: Response[] = [new Response("signed out", { status: 401 }), Response.json({ file: { disabledPackages: ["test-off", "no-such"] } })];
  globalThis.fetch = (async () => answers.shift()!) as unknown as typeof fetch;
  register(definePackage({ id: "test-off" }));
  await unregisterDisabledPackages();
  expect(registeredIds()).toContain("test-off");
  await unregisterDisabledPackages();
  expect(registeredIds()).not.toContain("test-off");
  for (const pkg of builtinPackages) expect(registeredIds()).toContain(pkg.id);
});

// principles.md 6: a loosened guard rail is always in view, so a hand-edited
// file can't take away the badge or the .env banner.
test("the file can't turn off the packages that show a loosened guard rail", async () => {
  globalThis.fetch = (async () => Response.json({ file: { disabledPackages: ["guard-rails", "env-files", "yolo"] } })) as unknown as typeof fetch;
  await unregisterDisabledPackages();
  expect(registeredIds()).toContain("guard-rails");
  expect(registeredIds()).toContain("env-files");
  expect(registeredIds()).toContain("yolo");
});

// In dev mode an edit to the package list runs packages/index.ts again: its
// dispose unregisters every built-in, and the new run registers them all.
test("a package the file turns off stays off when the package list runs again", async () => {
  globalThis.fetch = (async () => Response.json({ file: { disabledPackages: ["machines"] } })) as unknown as typeof fetch;
  await unregisterDisabledPackages();
  for (const pkg of builtinPackages) unregister(pkg.id);
  const again = "../../src/web/packages/index.ts?again";
  try {
    await import(again);
    expect(registeredIds()).not.toContain("machines");
    expect(registeredIds()).toContain("chat");
    expect(failedPackages).toEqual([]);
  } finally {
    unregister("machines");
    register(builtinPackages.find((pkg) => pkg.id === "machines")!);
  }
});

test("a broken file shows its problem, and Restore posts the chosen version", async () => {
  const versions = ["2026-12-15T09:00:00Z", "2026-12-14T09:00:00Z"];
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: null, problem: "line 3: unexpected }", versions });
  const ui = await renderSection();
  expect(ui.text()).toContain("line 3: unexpected }");
  const restores = ui.find("button").filter((button) => ui.props(button).children === "Restore");
  await act(async () => ui.props(restores[1]).onClick());
  await ui.done();
  expect(server.requests[1]).toEqual({ method: "POST", url: "/api/settings/restore", body: { stamp: "2026-12-14T09:00:00Z" } });
});

test("a fetch that fails shows that desk can't be reached", async () => {
  fakeServer({ effective: { defaults: EFFECTIVE }, file: null, problem: null, versions: [] });
  const ui = await renderSection();
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  await act(async () => ui.props(save).onClick());
  expect(ui.text()).toContain("Can't reach desk: Failed to fetch");
  await ui.done();
});

test("a saved per-model effort the model doesn't take stays visible", async () => {
  const file = { defaults: { efforts: { opus: "medium" } } };
  fakeServer({ effective: { defaults: EFFECTIVE }, file, problem: null, versions: [] });
  const ui = await renderSection();
  const select = ui.find("select")[1];
  const options = ui.find("option").filter((option) => option.parentNode === select);
  const values = options.map((option) => ui.props(option).value);
  expect(ui.props(select).value).toBe("medium");
  expect(values).toEqual(["", "low", "high", "max", "medium"]);
  expect(options[4].textContent).toBe("medium (not taken by Opus)");
  await ui.done();
});

// The whole Settings page in the fake DOM, so effects run and a section that
// throws shows its failure. Each path answers from `answers`; any other is a 404.
// Links come back as "text -> href", so a test can see where each one goes.
async function settingsPage(answers: Record<string, object> = {}): Promise<{ text: string; links: string[] }> {
  globalThis.fetch = (async (url: string) => {
    const answer = answers[url];
    return answer ? Response.json(answer) : new Response("not here", { status: 404 });
  }) as typeof fetch;
  (globalThis as any).location = { hash: "#settings", pathname: "/", search: "" };
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container, { onCaughtError() {} });
    await act(async () => root.render(<App store={createStore()} />));
    const text = dom.container.textContent as string;
    const links: string[] = [];
    const walk = (node: any) => {
      if (node.tagName === "a") links.push(`${node.textContent} -> ${node.attributes.href}`);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    await act(async () => root.unmount());
    return { text, links };
  } finally {
    dom.uninstall();
  }
}

test("a contributed section renders, and one that throws breaks only itself", async () => {
  const Throws = () => {
    throw new Error("boom");
  };
  register(definePackage({ id: "test-section", slots: { "settings.section": { render: () => <h2>Test section</h2> } } }));
  register(definePackage({ id: "test-throws", slots: { "settings.section": { render: Throws } } }));
  try {
    const { text } = await settingsPage();
    expect(text).toContain("Test section");
    expect(text).toContain("test-throws failed: boom");
    expect(text).toContain("Loaded packages");
  } finally {
    unregister("test-section");
    unregister("test-throws");
  }
});

test("Packages lists every registered package as on, and a failed one as off with its error", () => {
  registerPackages([definePackage({ id: "test-broken", defines: { "elsewhere.card": { kind: "many" } } })]);
  try {
    const html = renderToStaticMarkup(<PackagesSection />);
    for (const pkg of builtinPackages) expect(html).toContain(`<code>${pkg.id}</code> on`);
    expect(html).toContain("<code>test-broken</code> <span class=\"error\">off, failed: test-broken may only define slots named test-broken.*, not elsewhere.card</span>");
  } finally {
    failedPackages.length = 0;
  }
});

// A second copy failing on its id, as the dev reload of the package list
// does, says nothing about the copy that runs.
test("Packages says a running package is on even when a copy of it failed", () => {
  registerPackages([definePackage({ id: "chat" })]);
  try {
    const html = renderToStaticMarkup(<PackagesSection />);
    expect(html).toContain("<code>chat</code> on");
    expect(html).not.toContain("already registered");
  } finally {
    failedPackages.length = 0;
  }
});

test("the settings package loads on its own, before the package list", () => {
  const script = 'await import("./src/web/packages/settings/index.tsx"); console.log("ok");';
  const env = { ...process.env, HOME: "/nonexistent-home" };
  const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { env, cwd: join(import.meta.dir, "../.."), timeout: 15000 });
  expect(run.stderr.toString()).toBe("");
  expect(run.stdout.toString().trim()).toBe("ok");
});

test("Connection names the provider and where the key came from, and links to the connect page", async () => {
  const status = { llm: "anthropic", provider: "anthropic", keySource: "file", version: "1", defaultWorkspace: "/w" };
  const page = await settingsPage({ "/api/status": status });
  expect(page.text).toContain("Provider: Anthropic");
  expect(page.text).toContain("Key: the key you pasted, saved in credentials.json");
  expect(page.links).toContain("Change the connection -> #connect");
  const fromEnv = await settingsPage({ "/api/status": { ...status, keySource: "env" } });
  expect(fromEnv.text).toContain("Key: ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN");
});

test("Connection on the fake model says so and offers to connect one", async () => {
  const page = await settingsPage({ "/api/status": { llm: "fake", provider: null, keySource: null, version: "1", defaultWorkspace: "/w" } });
  expect(page.text).toContain("desk runs on the fake model: its replies are canned.");
  expect(page.text).not.toContain("Provider:");
  expect(page.links).toContain("Connect a model -> #connect");
});

test("the two package sections have different headings", async () => {
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: {}, problem: null, versions: [] });
  const ui = await renderSection();
  expect(ui.text()).toContain("Turn packages off");
  expect(ui.text()).not.toContain("Loaded packages");
  expect(renderToStaticMarkup(<PackagesSection />)).toContain("<h2>Loaded packages</h2>");
  expect(server.requests.length).toBeGreaterThan(0);
  await ui.done();
});

test("the guard rail for what is turned off names headings Settings draws", async () => {
  const { guardRailState } = await import("../../src/permissions/guard-rails.ts");
  const rail = guardRailState({ permissionsFile: "/nonexistent/p.json", settingsFile: "/nonexistent/s.json" }).find((row) => row.id === "turned-off")!;
  const named = rail.howToChange.match(/^Settings → (.+?), or /)![1]!.split(" or ");
  fakeServer({ effective: { defaults: EFFECTIVE }, file: {}, problem: null, versions: [] });
  const ui = await renderSection();
  for (const heading of named) expect(ui.text()).toContain(heading);
  expect(named).toContain("Turn packages off");
  await ui.done();
});

// The owner asked for a folder picker, not only a text field (2026-12-19).
test("Browse in New threads starts at the folder that applies now, and its choice is saved", async () => {
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: {}, problem: null, versions: [] });
  const settingsFetch = globalThis.fetch;
  const browsed: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/workspaces") return Response.json([]);
    if (!url.startsWith("/api/folders")) return settingsFetch(url, init);
    browsed.push(url);
    return Response.json({ path: "/home/me", parent: "/home", home: "/home/me", entries: [], more: false });
  }) as typeof fetch;
  const ui = await renderSection();
  const button = (text: string) => ui.find("button").find((each) => ui.props(each).children === text);
  await act(async () => ui.props(button("Browse")).onClick());
  expect(browsed).toEqual([`/api/folders?path=${encodeURIComponent("/home/me")}`]);
  await act(async () => ui.props(button("Use this folder")).onClick());
  await act(async () => ui.props(button("Save")).onClick());
  await ui.done();
  expect(server.requests.at(-1)!.body).toEqual({ settings: { defaults: { workspace: "/home/me" } } });
});

test("Appearance offers the Layout, Automatic until chosen, kept in this browser and following the palette", async () => {
  fakeServer({});
  const saved = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  try {
    const ui = await renderSection(AppearanceSection);
    const [layout] = ui.find("select");
    expect(layout.parentNode.textContent).toStartWith("Layout");
    expect(ui.find("option").map((option) => option.textContent)).toEqual(["Automatic", "Panes", "List"]);
    expect(ui.props(layout).value).toBe("automatic");

    await act(async () => ui.props(layout).onChange({ target: { value: "list" } }));
    expect(saved.get("desk.layout.mode")).toBe("list");
    expect(ui.props(layout).value).toBe("list");

    // "Layout: list / panes" in the palette saves the mode while the section shows.
    await act(async () => saveMode("panes"));
    expect(ui.props(layout).value).toBe("panes");
    await ui.done();
  } finally {
    delete (globalThis as any).localStorage;
  }
});

test("with the panes package off, Appearance offers no Layout", async () => {
  unregister("panes");
  try {
    const ui = await renderSection(AppearanceSection);
    expect(ui.find("select")).toEqual([]);
    expect(ui.text()).not.toContain("Layout");
    await ui.done();
  } finally {
    putBack(panes);
  }
});
