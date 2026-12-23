// BR4b: the host clicks, types, keeps tabs, the console and the network, and
// handles downloads and uploads, all against the Playwright stand-in.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CREDENTIAL_REFUSAL } from "../../src/browser/host.ts";
import { type FakePage, results, run, standIn } from "./stand-in.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-act-")));
const workspace = join(base, "ws");
const temp = join(base, "tmp");
mkdirSync(workspace);
mkdirSync(temp);
mkdirSync(join(workspace, "folder"));
writeFileSync(join(workspace, "notes.md"), "notes");
writeFileSync(join(workspace, ".env"), "KEY=fake");
writeFileSync(join(workspace, "taken.txt"), "here first");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const START = { id: 1, op: "start", args: { chromium: "/cr/chrome-headless-shell", workspace, readEnvFiles: false, localPorts: [] } };
const call = (op: string, args: object) => ({ id: 2, op, args });

// A field's own document: its window's origin, and its URL for a file: page.
const documentAt = (origin: string, href = `${origin}/`) => ({ getElementById: () => null, defaultView: { origin }, location: { href } });

// An element as typingTarget sees it in the page.
function element(tag: string, attributes: Record<string, string> = {}, extra: object = {}) {
  return {
    tagName: tag.toUpperCase(),
    isContentEditable: false,
    matches: () => ["input", "textarea", "select", "button", "a"].includes(tag),
    closest: () => null,
    getAttribute: (name: string) => attributes[name] ?? null,
    labels: [] as { textContent: string }[],
    ownerDocument: documentAt("https://example.com"),
    ...extra,
  };
}

// A page whose refs are the given elements, recording what the host does to them.
function formPage(elements: Record<string, object>) {
  const done: unknown[][] = [];
  const getByRef = (ref: string) => ({
    count: async () => (ref in elements ? 1 : 0),
    evaluate: async (read: (el: unknown) => unknown) => read(elements[ref]),
    click: async (options: object) => void done.push(["click", ref, options]),
    fill: async (text: string) => void done.push(["fill", ref, text]),
    press: async (key: string) => void done.push(["press", ref, key]),
    selectOption: async (option: object) => void done.push(["select", ref, option]),
    setInputFiles: async (paths: string[]) => void done.push(["files", ref, paths]),
  });
  const parts = {
    getByRef,
    mouse: { click: async (x: number, y: number, options: object) => void done.push(["mouse", x, y, options]) },
    keyboard: { press: async (key: string) => void done.push(["key", key]) },
  };
  return { fake: standIn(null, parts), done };
}

test("a click goes to a ref or to a point, with its button and count; bad points and mixed args are refused", async () => {
  const { fake, done } = formPage({ e1: element("button") });
  const replies = results(
    await run(fake, [
      START,
      call("click", { ref: "e1" }),
      call("click", { x: 10, y: 20, double: true, button: "right" }),
      call("click", { x: 1280, y: 0 }),
      call("click", { ref: "e1", x: 1, y: 1 }),
      call("click", { x: 5 }),
    ]),
  );
  expect(replies[0]).toEqual({ clicked: true, navigated: false, opened: [], downloads: [] });
  expect(done).toEqual([
    ["click", "e1", { button: "left", clickCount: 1, timeout: 5_000 }],
    ["mouse", 10, 20, { button: "right", clickCount: 2 }],
  ]);
  expect(replies[2]).toMatchObject({ ok: false, error: expect.stringMatching(/^bad args for click: x:/) });
  for (const reply of replies.slice(3)) expect(reply).toMatchObject({ ok: false, error: "bad args for click: args: give ref, or x and y" });
});

test("typing into a password, one-time-code or card field is refused, also through its label, and nothing is typed", async () => {
  const password = element("input", { type: "password" });
  const label = element("span", {}, { matches: () => false, closest: () => ({ control: password }) });
  const { fake, done } = formPage({
    e1: password,
    e2: element("input", { autocomplete: "one-time-code" }),
    e3: element("input", { autocomplete: "billing cc-number" }),
    e4: label,
  });
  const refs = ["e1", "e2", "e3", "e4"];
  const replies = results(await run(fake, [START, ...refs.map((ref) => call("type", { ref, text: "hunter2" }))]));
  expect(replies).toEqual(refs.map(() => ({ id: 2, ok: false, error: CREDENTIAL_REFUSAL })));
  expect(done).toEqual([]);
});

test("a field that looks like a credential field asks the owner first, and is typed only once its approval names it", async () => {
  const apiKey = element("input", { type: "text", name: "apikey" }, { labels: [{ textContent: "API key" }] });
  const { fake, done } = formPage({ e1: apiKey });
  const replies = results(
    await run(fake, [
      START,
      call("navigate", { url: "https://example.com/signin" }),
      call("type", { ref: "e1", text: "abc123" }),
      call("type", { ref: "e1", text: "abc123", approvedField: "Email" }),
      call("type", { ref: "e1", text: "abc123", approvedField: "API key" }),
      call("type", { ref: "e1", text: "abc123", approvedField: "API key", approvedSite: "https://example.com" }),
    ]),
  );
  const ask = { ask: { field: "API key", site: "https://example.com" } };
  expect(replies.slice(1)).toEqual([ask, ask, ask, { typed: "API key", navigated: false, opened: [], downloads: [] }]);
  expect(done).toEqual([["fill", "e1", "abc123"]]);
});

// Card, sign-in and one-time-code widgets often sit in another site's iframe.
test("the ask names the site of the field's own frame, and the approval must name that site", async () => {
  const labels = [{ textContent: "API key" }];
  const framed = element("input", { name: "apikey" }, { labels, ownerDocument: documentAt("https://pay.example.net") });
  const file = element("input", { name: "apikey" }, { labels, ownerDocument: documentAt("null", "file:///ws/form.html?x=1") });
  const { fake, done } = formPage({ e1: framed, e2: file });
  const approved = { text: "abc123", approvedField: "API key" };
  const replies = results(
    await run(fake, [
      START,
      call("navigate", { url: "https://example.com/checkout" }),
      call("type", { ref: "e1", ...approved, approvedSite: "https://example.com" }),
      call("type", { ref: "e1", ...approved, approvedSite: "https://pay.example.net" }),
      call("type", { ref: "e2", ...approved }),
    ]),
  );
  expect(replies.slice(1)).toEqual([
    { ask: { field: "API key", site: "https://pay.example.net" } },
    { typed: "API key", navigated: false, opened: [], downloads: [] },
    { ask: { field: "API key", site: "file:///ws/form.html" } },
  ]);
  expect(done).toEqual([["fill", "e1", "abc123"]]);
});

test("a plain field is filled and can take a key after; a select picks by label; a key alone goes to the page", async () => {
  const { fake, done } = formPage({ e1: element("input", { type: "email", name: "email" }), e2: element("select", { name: "country" }) });
  const replies = results(
    await run(fake, [
      START,
      call("type", { ref: "e1", text: "me@example.com", key: "Enter" }),
      call("type", { ref: "e2", text: "Canada" }),
      call("type", { key: "Shift+Tab" }),
      call("type", { ref: "e1", key: "Enter" }),
      call("type", { key: "a" }),
    ]),
  );
  expect(replies.slice(0, 3)).toEqual([
    { typed: "email", navigated: false, opened: [], downloads: [] },
    { typed: "country", navigated: false, opened: [], downloads: [] },
    { pressed: "Shift+Tab", navigated: false, opened: [], downloads: [] },
  ]);
  expect(done).toEqual([["fill", "e1", "me@example.com"], ["press", "e1", "Enter"], ["select", "e2", { label: "Canada" }], ["key", "Shift+Tab"]]);
  for (const reply of replies.slice(3)) expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/^bad args for type:/) });
});

test("tabs: a popup is a new tab, ids reuse the lowest free number, every result names its tab, and the 11th popup is closed", async () => {
  let fake: ReturnType<typeof standIn> | undefined;
  const opener = { mouse: { click: async () => void fake!.popup() } };
  fake = standIn(null, opener);
  const replies = await run(fake, [
    START,
    call("click", { x: 1, y: 1 }),
    call("tabs", { action: "switch", tab: "t2" }),
    call("tabs", { action: "close", tab: "t1" }),
    call("tabs", { action: "new", url: "https://example.com/" }),
    call("tabs", { action: "close" }),
    call("tabs", { action: "close" }),
    call("tabs", { action: "switch", tab: "t7" }),
    call("tabs", { action: "new", url: "http://10.0.0.1/" }),
  ]);
  const result = (n: number) => (replies[n] as { result: { tabs?: unknown; current?: string; opened?: string[]; tab: unknown } }).result;
  expect(result(1).opened).toEqual(["t2"]);
  expect(result(1).tab).toEqual({ id: "t1", of: 2, url: "about:blank", title: "Title" });
  expect(result(2).current).toBe("t2");
  expect(result(3).tabs).toEqual([{ id: "t2", url: "about:blank", title: "Title" }]);
  expect(result(4)).toMatchObject({ current: "t1", tabs: [{ id: "t1", url: "https://example.com/" }, { id: "t2" }] });
  expect(result(5)).toMatchObject({ current: "t2", tabs: [{ id: "t2" }] });
  expect(replies.slice(6)).toEqual([
    { id: 2, ok: false, error: "This is the only tab. Close the browser with browser_close." },
    { id: 2, ok: false, error: "There is no tab t7." },
    { id: 2, ok: false, error: expect.stringMatching(/^localhost and private addresses/) },
  ]);
  expect(fake.pages).toHaveLength(3);
});

test("at most 10 tabs: a further popup is closed at once, and a tab on a refused address shows no title", async () => {
  const fake = standIn();
  const replies = await run(fake, [
    START,
    () => fake.popup({ url: () => "http://127.0.0.1:9000/", title: async () => "SECRET" }),
    () => [3, 4, 5, 6, 7, 8, 9, 10, 11].forEach(() => fake.popup()),
    call("tabs", { action: "list" }),
    call("tabs", { action: "new" }),
  ]);
  const tabs = (replies[1] as { result: { tabs: { id: string; url: string; title: string }[] } }).result.tabs;
  expect(tabs.map((tab) => tab.id)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10"]);
  expect(tabs[1]).toEqual({ id: "t2", url: "(a local or private address, closed to the browser)", title: "" });
  expect(fake.pages).toHaveLength(11);
  expect(replies[2]).toEqual({ id: 2, ok: false, error: "At most 10 tabs can be open; close one first." });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
// Each says which frame it came from: the script's URL, the frame's URL.
const message = (type: string, text: string, from = "https://example.com/") => ({ type: () => type, text: () => text, location: () => ({ url: from }) });
function request(url: string, status: number | null, failure?: string, frame = "https://example.com/") {
  const response = async () => (status ? { status: () => status } : null);
  return { url: () => url, frame: () => ({ url: () => frame }), method: () => "GET", resourceType: () => "fetch", failure: () => (failure ? { errorText: failure } : null), response, sizes: async () => ({ responseBodySize: 12 }) };
}

test("the console keeps 200 entries and shows the newest 50, each cut at 500 characters; after and errorsOnly filter", async () => {
  const fake = standIn();
  const page = () => fake.pages[0] as FakePage;
  const replies = results(
    await run(fake, [
      START,
      () => {
        for (let i = 1; i <= 210; i += 1) page().emit("console", message("log", `line ${i}`));
        page().emit("console", message("error", "x".repeat(600)));
        page().emit("pageerror", new Error("boom"));
      },
      call("console", {}),
      call("console", { after: 209 }),
      call("console", { errorsOnly: true }),
    ]),
  );
  const [all, after, errors] = replies as { entries: { n: number; type: string; text: string }[] }[];
  expect(all!.entries).toHaveLength(50);
  expect(all!.entries.at(0)).toEqual({ n: 163, type: "log", text: "line 163" });
  expect(after!.entries.map((e) => e.n)).toEqual([210, 211, 212]);
  expect(errors!.entries).toEqual([{ n: 211, type: "error", text: "x".repeat(500) }, { n: 212, type: "error", text: "boom" }]);
});

test("the network keeps 300 requests and shows the newest 100, without query strings or fragments; failedOnly filters", async () => {
  const fake = standIn();
  const page = () => fake.pages[0] as FakePage;
  const replies = results(
    await run(fake, [
      START,
      async () => {
        for (let i = 1; i <= 305; i += 1) page().emit("requestfinished", request(`https://example.com/${i}?token=secret#part`, 200));
        page().emit("requestfinished", request("https://example.com/missing?sig=abc", 404));
        await settle();
        page().emit("requestfailed", request("http://127.0.0.1:9000/x?k=1", null, "net::ERR_ACCESS_DENIED"));
      },
      call("network", {}),
      call("network", { failedOnly: true }),
    ]),
  );
  const [all, failed] = replies as { entries: object[] }[];
  expect(all!.entries).toHaveLength(100);
  expect(all!.entries.at(0)).toEqual({ n: 208, method: "GET", url: "https://example.com/208", type: "fetch", status: 200, size: 12 });
  expect(JSON.stringify(all)).not.toContain("secret");
  expect(failed!.entries).toEqual([
    { n: 306, method: "GET", url: "https://example.com/missing", type: "fetch", status: 404, size: 12 },
    { n: 307, method: "GET", url: "http://127.0.0.1:9000/x", type: "fetch", status: null, size: null, failed: "net::ERR_ACCESS_DENIED" },
  ]);
});

// A redirect hop is never routed, so a frame can still sit on a refused address
// until desk blanks it; what it logged or loaded is its server's to choose.
test("the console and network keep nothing a refused frame produced, and no status or size from a refused URL", async () => {
  const fake = standIn();
  const page = () => fake.pages[0] as FakePage;
  const lan = "http://192.168.1.5/frame";
  const replies = results(
    await run(fake, [
      START,
      async () => {
        page().emit("console", message("log", "SECRET-CONSOLE", lan));
        page().emit("console", message("log", "kept"));
        page().emit("pageerror", Object.assign(new Error("SECRET-ERROR"), { stack: `Error: SECRET-ERROR\n    at ${lan}:1:59` }));
        page().emit("requestfinished", request("http://192.168.1.5/SECRET-PATH.png", 200, undefined, lan));
        page().emit("requestfailed", request("http://192.168.1.5/aborted", null, "net::ERR_ACCESS_DENIED"));
        page().emit("requestfinished", request("http://192.168.1.5/hop", 200));
        await settle();
      },
      call("console", {}),
      call("network", {}),
    ]),
  );
  expect(replies[0]).toEqual({ entries: [{ n: 1, type: "log", text: "kept" }] });
  expect(replies[1]).toEqual({
    entries: [
      { n: 2, method: "GET", url: "http://192.168.1.5/aborted", type: "fetch", status: null, size: null, failed: "net::ERR_ACCESS_DENIED" },
      { n: 3, method: "GET", url: "http://192.168.1.5/hop", type: "fetch", status: null, size: null },
    ],
  });
});

test("while any frame sits on a refused address, every page error and console message is dropped, whatever script it names", async () => {
  const frames = () => [{ url: () => "https://example.com/" }, { url: () => "http://10.0.0.1/" }];
  const fake = standIn(null, { frames });
  const page = () => fake.pages[0] as FakePage;
  const replies = results(
    await run(fake, [
      START,
      () => {
        page().emit("pageerror", Object.assign(new Error("SECRET-ERROR"), { stack: "Error: SECRET-ERROR\n    at <anonymous>:1:1" }));
        page().emit("console", message("log", "SECRET-CONSOLE", "https://cdn.example.com/a.js"));
      },
      call("console", {}),
    ]),
  );
  expect(replies[0]).toEqual({ entries: [] });
});

// A download as Playwright hands it over, its file already in the chat's temp folder.
function download(name: string, bytes: number | string, url = `https://example.com/${name}`) {
  const file = join(temp, `${name}-${Math.random()}`);
  writeFileSync(file, typeof bytes === "string" ? bytes : "");
  if (typeof bytes === "number") truncateSync(file, bytes);
  const calls: string[] = [];
  const fake = {
    url: () => url,
    suggestedFilename: () => name,
    path: async () => file,
    delete: async () => void calls.push("delete"),
    cancel: async () => void calls.push("cancel"),
    saveAs: async (path: string) => void calls.push(`saveAs ${path}`),
  };
  return { fake, calls };
}

test("a click's download is reported finished with its size; one over 100 MB is deleted; the 21st is canceled", async () => {
  const report = download("report.txt", "report body");
  const huge = download("huge.bin", 100 * 1024 * 1024 + 1);
  const extra = Array.from({ length: 19 }, (_, i) => download(`f${i}.txt`, "x"));
  let fake: ReturnType<typeof standIn> | undefined;
  const page = () => fake!.pages[0] as FakePage;
  fake = standIn(null, { mouse: { click: async () => page().emit("download", report.fake) } });
  const replies = results(
    await run(fake, [
      START,
      call("click", { x: 1, y: 1 }),
      () => page().emit("download", huge.fake),
      () => extra.forEach((d) => page().emit("download", d.fake)),
      call("save_download", { download: "d2", path: join(workspace, "huge.bin") }),
      call("save_download", { download: "d21", path: join(workspace, "f.txt") }),
    ]),
  );
  expect(replies[0]).toEqual({ clicked: true, navigated: false, opened: [], downloads: [{ id: "d1", name: "report.txt", state: "finished", size: 11 }] });
  expect(huge.calls).toEqual(["delete"]);
  expect(replies[1]).toEqual({ id: 2, ok: false, error: "d2 failed: it is over 100 MB, desk's limit, so desk deleted it" });
  expect(extra.at(-1)!.calls).toEqual(["cancel"]);
  expect(replies[2]).toEqual({ id: 2, ok: false, error: "d21 failed: this browser has had 20 downloads, desk's limit" });
});

// A redirect hop is never routed, so a link can still land a download on a refused address.
test("a download from a refused address, or a blob of one, is canceled and deleted, never named or saved", async () => {
  const fromLan = download("SECRET-NAME.txt", "SECRET-BODY", "http://192.168.1.5/secret.txt");
  const fromBlob = download("SECRET-BLOB.txt", "SECRET-BODY", "blob:http://127.0.0.1:9000/0f3c");
  const fake = standIn();
  const page = () => fake.pages[0] as FakePage;
  const replies = results(
    await run(fake, [
      START,
      () => [fromLan, fromBlob].forEach((d) => page().emit("download", d.fake)),
      call("save_download", { download: "d1", path: join(workspace, "lan.txt") }),
      call("save_download", { download: "d2", path: join(workspace, "blob.txt") }),
    ]),
  );
  const error = "failed: it came from a local or private address, closed to the browser, so desk deleted it";
  expect(replies).toEqual([{ id: 2, ok: false, error: `d1 ${error}` }, { id: 2, ok: false, error: `d2 ${error}` }]);
  expect([fromLan.calls, fromBlob.calls]).toEqual([["cancel", "delete"], ["cancel", "delete"]]);
  expect(JSON.stringify(replies)).not.toContain("SECRET");
  expect(existsSync(join(workspace, "lan.txt")) || existsSync(join(workspace, "blob.txt"))).toBe(false);
});

test("a navigation that turns into a download reports the download, not Playwright's error", async () => {
  const file = download("data.csv", "a,b");
  let fake: ReturnType<typeof standIn> | undefined;
  const goto = async () => {
    (fake!.pages[0] as FakePage).emit("download", file.fake);
    throw new Error("Download is starting\ncall log");
  };
  fake = standIn(null, { goto });
  const replies = results(await run(fake, [START, call("navigate", { url: "https://example.com/data.csv" })]));
  expect(replies[0]).toEqual({ navigated: false, opened: [], downloads: [{ id: "d1", name: "data.csv", state: "finished", size: 3 }] });
});

test("an action's own error still fails the call when a download starts in its window", async () => {
  const { fake } = formPage({});
  const page = () => fake.pages[0] as FakePage;
  // As a page that starts a download every 100 ms would. The test waits for
  // each one, so none fires after the file's temp folder is gone, where its
  // error would land in whichever test runs next.
  const fired: Promise<void>[] = [];
  const soon = () => void fired.push(new Promise((done) => setTimeout(() => (page().emit("download", download("x.txt", "x").fake), done()), 50)));
  const replies = results(await run(fake, [START, soon, call("navigate", { url: "http://10.0.0.1/" }), soon, call("click", { ref: "e999" })]));
  await Promise.all(fired);
  expect(replies).toEqual([
    { id: 2, ok: false, error: expect.stringMatching(/^localhost and private addresses/) },
    { id: 2, ok: false, error: "e999 isn't on the current page. Read the page again (browser_read) for fresh refs." },
  ]);
});

test("a save goes to the host's saveAs only for a new path inside the workspace that isn't a .env file", async () => {
  const report = download("report.txt", "report body");
  const fake = standIn();
  const target = join(workspace, "downloads", "report.txt");
  const replies = results(
    await run(fake, [
      { ...START, args: { ...START.args, readEnvFiles: true } },
      () => (fake.pages[0] as FakePage).emit("download", report.fake),
      call("save_download", { download: "d9", path: join(workspace, "x.txt") }),
      call("save_download", { download: "d1", path: join(workspace, "taken.txt") }),
      call("save_download", { download: "d1", path: join(workspace, ".env.local") }),
      call("save_download", { download: "d1", path: join(base, "outside.txt") }),
      call("save_download", { download: "d1", path: target }),
    ]),
  );
  expect(replies.slice(0, 4)).toEqual([
    { id: 2, ok: false, error: "There is no download d9." },
    { id: 2, ok: false, error: `${join(workspace, "taken.txt")} already exists; pick a new name.` },
    { id: 2, ok: false, error: expect.stringContaining("is a .env file") },
    { id: 2, ok: false, error: expect.stringContaining("is outside the workspace") },
  ]);
  expect(replies[4]).toEqual({ saved: target, size: 11 });
  expect(report.calls).toEqual([`saveAs ${target}`]);
  expect(existsSync(join(workspace, ".env.local")) || existsSync(join(base, "outside.txt"))).toBe(false);
});

test("an upload takes up to 10 workspace files of 50 MB in all, never a folder, a .env file or a file outside", async () => {
  writeFileSync(join(workspace, "big.bin"), "");
  truncateSync(join(workspace, "big.bin"), 50 * 1024 * 1024 + 1);
  const { fake, done } = formPage({ e1: element("input", { type: "file" }) });
  const upload = (paths: string[]) => call("upload", { ref: "e1", paths });
  const replies = results(
    await run(fake, [
      START,
      upload([join(workspace, "notes.md")]),
      upload([join(workspace, "notes.md"), join(workspace, ".env")]),
      upload([join(workspace, "folder")]),
      upload(["/etc/hosts"]),
      upload([join(workspace, "big.bin")]),
      upload(Array.from({ length: 11 }, () => join(workspace, "notes.md"))),
    ]),
  );
  expect(replies[0]).toEqual({ uploaded: ["notes.md"] });
  expect(done).toEqual([["files", "e1", [join(workspace, "notes.md")]]]);
  expect(replies.slice(1)).toEqual([
    { id: 2, ok: false, error: expect.stringContaining("is a .env file") },
    { id: 2, ok: false, error: `${join(workspace, "folder")} isn't a file; desk uploads files only.` },
    { id: 2, ok: false, error: expect.stringContaining("is outside the workspace") },
    { id: 2, ok: false, error: "These files come to more than 50 MB, desk's limit for one upload." },
    { id: 2, ok: false, error: expect.stringMatching(/^bad args for upload: paths:/) },
  ]);
});

test("nothing the page logs while the owner has the browser is kept: one line says so", async () => {
  const fake = standIn();
  const page = () => fake.pages[0] as FakePage;
  const replies = results(
    await run(fake, [
      START,
      () => page().emit("console", message("log", "before")),
      call("owner", { on: true }),
      () => {
        page().emit("console", message("log", "pw field now hunter2"));
        page().emit("console", message("log", "pw field now hunter2-pw"));
        page().emit("pageerror", new Error("bad code 424242"));
      },
      call("owner", { on: false }),
      () => page().emit("console", message("log", "after")),
      call("console", {}),
    ]),
  );
  const shown = replies.at(-1) as { entries: { type: string; text: string }[] };
  expect(shown.entries.map((e) => e.text)).toEqual(["before", "(desk hid what the page logged while the owner had the browser)", "after"]);
  for (const secret of ["hunter2", "424242"]) expect(JSON.stringify(replies)).not.toContain(secret);
});
