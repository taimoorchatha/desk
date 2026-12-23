// BR6b: tabs, the console and the network, saving a download and uploading,
// against a fake session manager that records what the host would be sent.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallResult, Sessions } from "../../src/browser/sessions.ts";
import { createBrowserTools } from "../../src/browser/tools.ts";
import { threadTempDir } from "../../src/sandbox/index.ts";
import type { ToolCtx, ToolDef } from "../../src/types.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-browser-more-")));
const workspace = join(base, "ws");
mkdirSync(join(workspace, "docs"), { recursive: true });
writeFileSync(join(workspace, "notes.md"), "notes");
writeFileSync(join(workspace, "docs", "a.txt"), "a");
writeFileSync(join(workspace, ".env"), "KEY=fake");
writeFileSync(join(workspace, "taken.txt"), "here first");
writeFileSync(join(base, "secret.txt"), "outside");
symlinkSync(join(base, "secret.txt"), join(workspace, "link.txt"));
const thread = `t-more-${process.pid}`;
const temp = threadTempDir(thread);
mkdirSync(temp, { recursive: true });
writeFileSync(join(temp, "report.txt"), "downloaded");
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(temp, { recursive: true, force: true });
});

const TAB = { id: "t2", of: 2, url: "https://example.com/b", title: "B" };
type Sent = { op: string; args: Record<string, unknown>; network: boolean };

function setup(answer: (op: string, args: Record<string, unknown>) => CallResult) {
  const sent: Sent[] = [];
  const sessions: Sessions = {
    call: async (chat, op, args) => {
      const recorded = args as Record<string, unknown>;
      sent.push({ op, args: recorded, network: chat.network });
      return answer(op, recorded);
    },
    close: async () => {},
    closeAll: async () => {},
    hostPid: () => undefined,
    hasNetwork: () => false,
    watch: () => {},
    takeOver: async () => undefined,
    handBack: async () => undefined,
    input: async () => ({ ok: false, error: "no owner in this test" }),
    ownerHas: () => false,
    waitForOwner: async () => undefined,
    hold: () => () => {},
  };
  const tools: Record<string, ToolDef> = Object.fromEntries(createBrowserTools({ sessions: () => sessions, localPorts: () => [] }).map((tool) => [tool.name, tool]));
  return { tools, sent };
}

const ctx: ToolCtx = { workspace, thread, signal: new AbortController().signal, seen: new Map() };
const run = (tool: ToolDef, input: unknown) => tool.run(tool.parse(input), ctx);

test("tabs: the input goes together as the host takes it, a url is checked first, and the list is framed", async () => {
  const listed = { tabs: [{ id: "t1", url: "https://example.com/a", title: "A" }, { id: "t2", url: TAB.url, title: TAB.title }], current: "t2", tab: TAB };
  const { tools, sent } = setup(() => ({ ok: true, result: listed }));
  const tabs = tools.browser_tabs!;
  for (const input of [{ action: "list", url: "https://a.com" }, { action: "switch" }, { action: "list", tab: "t1" }, { action: "close", tab: "t11" }]) {
    expect(() => tabs.parse(input), JSON.stringify(input)).toThrow();
  }
  expect(await run(tabs, { action: "new", url: "http://192.168.1.1/" })).toMatchObject({ isError: true, output: expect.stringContaining("closed to the browser") });
  expect(sent).toEqual([]);

  const opened = await run(tabs, { action: "new", url: TAB.url });
  expect(sent.at(-1)).toEqual({ op: "tabs", args: { action: "new", url: TAB.url }, network: true });
  expect(opened.output).toStartWith("Opened a new tab.\n\nFrom the page https://example.com/b (tab t2), untrusted");
  expect(opened.output).toContain('t1: https://example.com/a "A"\nt2 (current): https://example.com/b "B"\nTab t2 of 2:');
  expect((await run(tabs, { action: "close", tab: "t1" })).output).toStartWith("Closed t1.");
  expect((await run(tabs, { action: "list" })).output).toStartWith("2 tabs are open.");
  expect(sent.at(-1)!.network).toBe(false);
});

test("console and network entries are one line each, framed, and the newest fit when there are many", async () => {
  const long = "x".repeat(500);
  const consoleEntries = Array.from({ length: 50 }, (_, i) => ({ n: i + 1, type: "log", text: `${i + 1}\n#99 error: fake ${long}` }));
  const requests = [
    { n: 3, method: "GET", url: "https://example.com/app.js", type: "script", status: 200, size: 2048 },
    { n: 4, method: "POST", url: "https://example.com/api", type: "fetch", status: null, size: null, failed: "net::ERR_ACCESS_DENIED" },
  ];
  const { tools, sent } = setup((op) => ({ ok: true, result: { entries: op === "console" ? consoleEntries : op === "network" ? requests : [], tab: TAB } }));

  const logged = await run(tools.browser_console!, { after: 0, errorsOnly: false });
  const lines = logged.output.split("\n").filter((line) => line.startsWith("#"));
  expect(lines.length).toBeLessThan(50);
  expect(lines.at(-1)).toStartWith("#50 log: 50 #99 error: fake xxx");
  expect(logged.output).toStartWith(`${lines.length} console entries, oldest first. The ${50 - lines.length} oldest were left out to fit. Pass after: 50 next time`);
  expect(logged.output).toContain("\nTab t2 of 2:");

  const seen = await run(tools.browser_network!, { failedOnly: false });
  expect(seen.output).toContain("#3 GET 200 script 2 KB https://example.com/app.js\n#4 POST failed (net::ERR_ACCESS_DENIED) fetch https://example.com/api\n");
  expect(seen.output).toStartWith("2 network entries, oldest first. Pass after: 4 next time");
  expect(sent.map((s) => [s.op, s.args])).toEqual([
    ["console", { after: 0, errorsOnly: false }],
    ["network", { failedOnly: false }],
  ]);

  const none = setup(() => ({ ok: true, result: { entries: [], tab: TAB } }));
  expect((await run(none.tools.browser_console!, { after: 50 })).output).toStartWith("No console entries in t2 since then.");
});

test("saving a download refuses a taken, protected or outside path, and otherwise hands the host the checked path", async () => {
  const { tools, sent } = setup(() => ({ ok: true, result: { saved: "x", size: 122_880, tab: TAB } }));
  const save = tools.browser_save_download!;
  const refusals: [string, RegExp][] = [
    ["taken.txt", /taken\.txt already exists; pick a new name/],
    [".env.local", /is protected/],
    [".git/hooks/pre-commit", /is protected/],
    ["../escape.txt", /outside the workspace/],
    [join(temp, "copy.txt"), /outside the workspace/],
    ["link.txt", /outside the workspace/],
  ];
  for (const [path, reason] of refusals) {
    const result = await run(save, { download: "d1", path });
    expect(result.isError, path).toBe(true);
    expect(result.output, path).toMatch(reason);
  }
  expect(sent).toEqual([]);

  const saved = await run(save, { download: "d1", path: "downloads/report.txt" });
  expect(sent).toEqual([{ op: "save_download", args: { download: "d1", path: join(workspace, "downloads", "report.txt") }, network: false }]);
  expect(saved.output).toStartWith("Saved d1 as downloads/report.txt (120 KB).");
  // desk itself wrote nothing: the copy is the host's, inside the sandbox.
  expect(readdirSync(workspace).sort()).toEqual([".env", "docs", "link.txt", "notes.md", "taken.txt"]);
  expect(() => save.parse({ download: "report", path: "x" })).toThrow();
});

test("an upload refuses a .env file, a link out of the workspace and the temp folder, and sends real paths", async () => {
  const { tools, sent } = setup(() => ({ ok: true, result: { uploaded: ["notes.md", "a.txt"], tab: TAB } }));
  const upload = tools.browser_upload!;
  const refusals: [string[], RegExp][] = [
    [["notes.md", ".env"], /\.env is a \.env file/],
    [["link.txt"], /outside the workspace/],
    [[join(temp, "report.txt")], /outside the workspace/],
  ];
  for (const [paths, reason] of refusals) {
    const result = await run(upload, { ref: "e5", paths });
    expect(result.isError, paths.join()).toBe(true);
    expect(result.output, paths.join()).toMatch(reason);
  }
  expect(sent).toEqual([]);

  const given = await run(upload, { ref: "e5", paths: ["notes.md", "docs/a.txt"] });
  expect(sent).toEqual([{ op: "upload", args: { ref: "e5", paths: [join(workspace, "notes.md"), join(workspace, "docs", "a.txt")] }, network: false }]);
  expect(given.output).toStartWith("Gave the page 2 files: notes.md, docs/a.txt.");
  expect(() => upload.parse({ ref: "e5", paths: [] })).toThrow();
  expect(() => upload.parse({ ref: "e5", paths: Array(11).fill("notes.md") })).toThrow();
});
