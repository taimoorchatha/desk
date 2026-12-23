import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import type { HttpDeps } from "../../src/http/routes.ts";
import { threadEvents } from "../../src/store/events.ts";
import { CHROMIUM_REVISION, browsersFolder, installed } from "../../src/browser/install.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { Effort, EventData } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// An empty home, so the owner's own ~/.claude/skills never reach the prompts of these chats.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-settings-home-")));
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

const KEY = "sk-ant-api03-settings-test-key";
let desk: ReturnType<typeof startDesk>;
let home: string;
let file: string;

beforeEach(() => {
  desk = startDesk();
  // A fake desk home, so no test reads or writes the owner's settings.
  home = realpathSync(mkdtempSync(join(tmpdir(), "desk-settings-home-")));
  file = join(home, "settings.json");
  (desk.deps as HttpDeps).settingsFile = file;
  writeFileSync(join(home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: KEY } }));
});

afterEach(() => {
  desk.stop();
  rmSync(home, { recursive: true, force: true });
});

function send(method: "PUT" | "POST", path: string, body: unknown): Promise<Response> {
  const headers = { ...desk.headers, "content-type": "application/json" };
  return fetch(`http://${desk.host}${path}`, { method, headers, body: JSON.stringify(body) });
}

async function created(body: unknown = {}): Promise<EventData["thread.created"]> {
  const res = await desk.api("/api/threads", body);
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  return threadEvents(desk.db, id)[0]!.data as EventData["thread.created"];
}

// New chats get the browser's tools only once Chromium is installed.
const isBrowserTool = (tool: { name: string }) => tool.name.startsWith("browser_");
const forNewChats = () => toApiTools(installed() ? builtinTools : builtinTools.filter((tool) => !isBrowserTool(tool)));

function listModels(models: Record<string, Effort[]>) {
  desk.deps.models = async () => Object.entries(models).map(([id, efforts]) => ({ id, name: id, contextWindow: 1000, efforts }));
}

// Without this, every HTTP test that makes a thread would read the owner's
// live settings, and fail once the owner saves a default.
test("a test desk has its own settings file, never the owner's", () => {
  const fresh = startDesk();
  const own = fresh.deps.settingsFile;
  fresh.stop();
  expect(own).toStartWith(realpathSync(tmpdir()));
  expect(own.startsWith(config.home)).toBe(false);
});

test("no file gives today's thread.created", async () => {
  const { title, model, effort, system, workspace } = desk.deps.defaults;
  const made = await created();
  expect(made).toEqual({ title, model, effort, system: expect.stringMatching(/^You are a chat in desk/), workspace, tools: forNewChats() });
  expect(made.system).toEndWith(`\n\n${system}`);
});

test("a file's model, effort, folder, title and system prompt land on new threads, and a body still wins", async () => {
  listModels({ "claude-a": ["low", "high"], "claude-b": ["low", "high"] });
  const earlier = await created();
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-settings-ws-")));
  const defaults = { model: "claude-b", effort: "low", workspace: folder, title: "Chat", system: "Be kind." };
  expect((await send("PUT", "/api/settings", { settings: { defaults } })).status).toBe(200);

  expect(await created()).toMatchObject({ ...defaults, system: expect.stringMatching(/\n\nBe kind\.$/) });
  const chosen = { model: "claude-a", effort: "high", workspace: desk.deps.defaults.workspace };
  expect(await created(chosen)).toMatchObject(chosen);
  expect(earlier).toMatchObject({ model: "claude-a", title: "New thread" });
});

test("an effort per model wins, a level the model doesn't take becomes high, and an unlisted model falls back", async () => {
  listModels({ "claude-a": ["low", "medium", "high"], "claude-b": ["low", "max"] });
  writeFileSync(file, JSON.stringify({ defaults: { model: "claude-b", effort: "max", efforts: { "claude-b": "low" } } }));
  expect(await created()).toMatchObject({ model: "claude-b", effort: "low" });
  expect(await created({ model: "claude-a" })).toMatchObject({ model: "claude-a", effort: "high" });

  writeFileSync(file, JSON.stringify({ defaults: { model: "claude-gone" } }));
  expect(await created()).toMatchObject({ model: "claude-a", effort: "medium" });
});

test("a disabled tool isn't pinned on new threads, and a thread made before keeps its tools", async () => {
  const { id: earlier } = (await (await desk.api("/api/threads", {})).json()) as { id: string };
  writeFileSync(file, JSON.stringify({ disabledTools: ["run_command", "no_such_tool"] }));
  const later = await created();
  const all = forNewChats();
  expect(later.tools).toEqual(all.filter((tool) => tool.name !== "run_command"));
  expect(threadEvents(desk.db, earlier)[0]!.data).toMatchObject({ tools: all });
});

test("new chats get the browser's tools only once Chromium is installed, and a chat made before keeps its list", async () => {
  const saved = { home: process.env.HOME, cache: process.env.XDG_CACHE_HOME };
  process.env.HOME = home;
  delete process.env.XDG_CACHE_HOME;
  try {
    const before = await created();
    expect(before.tools!.some(isBrowserTool)).toBe(false);
    const folder = join(browsersFolder(), `chromium-headless-shell-${CHROMIUM_REVISION}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, ".desk-installed"), "");
    const after = await created();
    expect(after.tools).toEqual(toApiTools(builtinTools));
    expect(after.tools!.filter(isBrowserTool).map((tool) => tool.name)).toContain("browser_navigate");
  } finally {
    process.env.HOME = saved.home;
    if (saved.cache !== undefined) process.env.XDG_CACHE_HOME = saved.cache;
  }
});

test("the settings answer names every built-in tool, so the page can offer a switch for each", async () => {
  writeFileSync(file, JSON.stringify({ disabledTools: ["run_command"] }));
  const body = (await (await desk.api("/api/settings")).json()) as any;
  expect(body.tools).toEqual(builtinTools.map((tool) => tool.name));
  expect(body.file.disabledTools).toEqual(["run_command"]);
});

test("a broken file reports its problem and desk still serves the built-in defaults", async () => {
  writeFileSync(file, "{ broken");
  const body = (await (await desk.api("/api/settings")).json()) as any;
  expect(body.problem).toContain("not valid JSON");
  expect(body.effective.defaults).toEqual({ ...desk.deps.defaults, efforts: {}, followLastModel: true });
  expect(await created()).toMatchObject({ model: "fake", title: "New thread" });
});

test("save writes a version first, keeps keys it doesn't name, and restore brings a version back", async () => {
  writeFileSync(file, JSON.stringify({ defaults: { title: "First" }, disabledTools: ["run_command"] }));
  const saved = (await (await send("PUT", "/api/settings", { settings: { defaults: { title: "Second" } } })).json()) as any;
  expect(saved.file).toEqual({ defaults: { title: "Second" }, disabledTools: ["run_command"] });
  expect(saved.effective.defaults.title).toBe("Second");
  expect(saved.versions.length).toBe(1);

  const restored = (await (await send("POST", "/api/settings/restore", { stamp: saved.versions[0] })).json()) as any;
  expect(restored.file.defaults).toEqual({ title: "First" });
  expect(restored.versions.length).toBe(2);
  expect(JSON.parse(readFileSync(file, "utf8")).defaults).toEqual({ title: "First" });
});

test("a bad save or an unknown version is refused, and the file is left alone", async () => {
  writeFileSync(file, JSON.stringify({ defaults: { title: "Kept" } }));
  expect((await send("PUT", "/api/settings", { settings: { defaults: { effort: "huge" } } })).status).toBe(400);
  expect((await send("POST", "/api/settings/restore", { stamp: "../credentials" })).status).toBe(404);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ defaults: { title: "Kept" } });
});

test("a thread under the settings' default title takes one from the first message", async () => {
  writeFileSync(file, JSON.stringify({ defaults: { title: "Chat" } }));
  const res = await desk.api("/api/threads", {});
  const { id } = (await res.json()) as { id: string };
  await desk.api(`/api/threads/${id}/messages`, { text: "Plan the trip", clientId: "c1" });
  const renamed = threadEvents(desk.db, id).find((event) => event.type === "thread.renamed");
  expect(renamed?.data).toEqual({ title: "Plan the trip", auto: true });
});

test("the settings routes need a session, and never carry the saved key", async () => {
  const anonymous = await fetch(`http://${desk.host}/api/settings`, { headers: { host: desk.host } });
  expect(anonymous.status).toBe(401);
  writeFileSync(file, JSON.stringify({}));
  const put = await (await send("PUT", "/api/settings", { settings: { defaults: { model: "fake" } } })).text();
  const restore = await (await send("POST", "/api/settings/restore", { stamp: JSON.parse(put).versions[0] })).text();
  const get = await (await desk.api("/api/settings")).text();
  expect(JSON.parse(restore).versions.length).toBe(2);
  for (const text of [put, restore, get]) expect(text).not.toContain(KEY);
});
