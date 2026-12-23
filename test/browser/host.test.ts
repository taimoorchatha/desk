import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_WEBRTC_SCRIPT, WEBRTC_FLAG } from "../../src/browser/host.ts";
import { PAGE_TEXT_CAP } from "../../src/browser/page-text.ts";
import { HELP, parseArgs } from "../../src/cli/args.ts";
import { results, run, standIn } from "./stand-in.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-host-")));
const workspace = join(base, "ws");
mkdirSync(join(base, "home"));
mkdirSync(workspace);
writeFileSync(join(workspace, "index.html"), "<h1>hi</h1>");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const START = { id: 1, op: "start", args: { chromium: "/cr/chrome-headless-shell", workspace, readEnvFiles: false, localPorts: [5173] } };

test("bad lines and bad args are refused, unknown ops get an error, and nothing runs before start", async () => {
  const replies = await run(standIn(), [
    "not json",
    '{"op":"navigate"}',
    { id: 2, op: "fly", args: {} },
    { id: 3, op: "navigate", args: { url: "https://example.com" } },
    { id: 4, op: "start", args: { ...START.args, localPorts: [80] } },
  ]);
  const refused = { id: null, ok: false, error: "desk's browser host takes one JSON request per line: {id, op, args}" };
  expect(replies.slice(0, 4)).toEqual([refused, refused, { id: 2, ok: false, error: 'unknown op "fly"' }, { id: 3, ok: false, error: "the browser isn't started" }]);
  expect(replies[4]).toMatchObject({ id: 4, ok: false, error: expect.stringMatching(/^bad args for start: localPorts.0:/) });
});

test("Chromium gets the WebRTC flag and no sandbox of its own; the context gets the init script and blocks service workers", async () => {
  const fake = standIn();
  expect(await run(fake, [START])).toEqual([{ id: 1, ok: true, result: { started: true } }]);
  expect(fake.seen.launch).toEqual([{ executablePath: "/cr/chrome-headless-shell", headless: true, chromiumSandbox: false, args: [WEBRTC_FLAG] }]);
  expect(fake.seen.contexts[0]).toMatchObject({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block", permissions: [] });
  expect(fake.seen.scripts).toEqual([NO_WEBRTC_SCRIPT]);
});

test("the end of stdin closes the browser, and the host returns", async () => {
  const fake = standIn();
  await run(fake, [START]);
  expect(fake.seen.closed).toBe(1);
});

test("the route aborts file: URLs outside the workspace and local addresses, and lets the rest through", async () => {
  const fake = standIn();
  await run(fake, [START]);
  expect(await fake.route(`file://${workspace}/index.html`)).toBe("continue");
  expect(await fake.route("https://example.com/app.js")).toBe("continue");
  expect(await fake.route("http://127.0.0.1:5173/")).toBe("continue");
  for (const refused of ["file:///etc/hosts", `file://${workspace}/.env`, "http://127.0.0.1:8080/", "http://localhost/", "http://192.168.1.1/", "http://169.254.169.254/latest"]) {
    expect([refused, await fake.route(refused)]).toEqual([refused, "abort accessdenied"]);
  }
});

test("the WebSocket route closes a refused socket with code 1008 and connects the rest", async () => {
  const fake = standIn();
  await run(fake, [START]);
  expect(fake.socket("wss://example.com/live")).toBe("connected");
  expect(fake.socket("ws://127.0.0.1:5173/hmr")).toBe("connected");
  expect(fake.socket("ws://127.0.0.1:9000/")).toMatchObject({ code: 1008, reason: expect.stringMatching(/^localhost and private addresses/) });
});

test("navigate refuses a local URL itself, and blanks a public name that landed on a local address", async () => {
  const plain = await run(standIn({ ipAddress: "93.184.215.14", port: 443 }), [START, { id: 2, op: "navigate", args: { url: "https://example.com/" } }]);
  const tab = { id: "t1", of: 1, url: "https://example.com/", title: "Title" };
  expect(plain[1]).toEqual({ id: 2, ok: true, result: { url: "https://example.com/", title: "Title", status: 200, navigated: true, opened: [], downloads: [], tab } });

  const rebound = standIn({ ipAddress: "127.0.0.1", port: 443 });
  const replies = await run(rebound, [START, { id: 2, op: "navigate", args: { url: "https://rebind.example/" } }, { id: 3, op: "navigate", args: { url: "http://10.0.0.1/" } }]);
  expect(replies[1]).toEqual({ id: 2, ok: false, error: "rebind.example led to the local address 127.0.0.1, which is closed to the browser; desk blanked the tab." });
  expect(replies[2]).toMatchObject({ id: 3, ok: false, error: expect.stringMatching(/^localhost and private addresses/) });
  expect(rebound.seen.gotos).toEqual(["https://rebind.example/", "about:blank"]);
});

test("desk browser-host answers on stdout and exits when stdin ends", async () => {
  expect(parseArgs(["browser-host"])).toEqual({ action: "browser-host" });
  expect(HELP).not.toContain("browser-host");
  const main = join(import.meta.dir, "../../src/main.ts");
  const env = { PATH: process.env.PATH ?? "", HOME: join(base, "home") };
  const proc = Bun.spawn([process.execPath, "--no-env-file", main, "browser-host"], { env, cwd: base, stdin: "pipe", stdout: "pipe" });
  proc.stdin.write('{"id":7,"op":"fly","args":{}}\n');
  await proc.stdin.end();
  expect(await new Response(proc.stdout).text()).toBe('{"id":7,"ok":false,"error":"unknown op \\"fly\\""}\n');
  expect(await proc.exited).toBe(0);
}, 20_000);

// An element as the host's typingTarget sees it in the page.
function element(attributes: Record<string, string>) {
  const ownerDocument = { getElementById: () => null, defaultView: { origin: "https://example.com" }, location: { href: "https://example.com/" } };
  return { tagName: "INPUT", isContentEditable: false, matches: () => true, closest: () => null, getAttribute: (name: string) => attributes[name] ?? null, labels: [], ownerDocument };
}

// A page with a password field, an email field, a field labelled as a
// verification code and some text, for read and screenshot. Its text is read
// through `document`, given here as a parameter.
function formPage(sizes: Record<number, number> = {}, document: object = { body: { innerText: "Welcome\nSign in" } }) {
  const elements: Record<string, ReturnType<typeof element>> = { e2: element({ type: "password" }), e3: element({ type: "email" }), e4: element({ "aria-label": "Verification code", inputmode: "numeric" }) };
  const nodes = [{ role: "textbox", name: "Password", ref: "e2", text: "hunter2" }, { role: "textbox", name: "Email", ref: "e3", text: "me@example.com" }, { role: "textbox", name: "Verification code", ref: "e4", text: "424242" }, "Welcome"];
  const seen = { snapshots: [] as unknown[], shots: [] as { from: string; options: { quality: number; mask: { selector: string }[] } }[] };
  const shoot = (from: string) => async (options: { quality: number; mask: { selector: string }[] }) => {
    seen.shots.push({ from, options });
    return Buffer.alloc(sizes[options.quality] ?? 10, 1);
  };
  const getByRef = (ref: string) => ({
    count: async () => (ref in elements || ref === "e1" ? 1 : 0),
    evaluate: async (read: (el: unknown) => unknown) => read(elements[ref]),
    innerText: async () => `text of ${ref}`,
    ariaSnapshotJSON: async (options: unknown) => (seen.snapshots.push([ref, options]), nodes.slice(3)),
    screenshot: shoot(ref),
  });
  // The main frame holds the three fields; the card frame none.
  const fields = Object.values(elements);
  const locator = (frame: string, selector: string) => ({
    frame,
    selector,
    count: async () => (frame === "main" ? fields.length : 0),
    nth: (n: number) => ({ frame, selector, n, evaluate: async (read: (el: unknown) => unknown) => read(fields[n]) }),
  });
  const parts = {
    ariaSnapshotJSON: async (options: unknown) => (seen.snapshots.push(["page", options]), [{ role: "main", ref: "e1", children: nodes }]),
    getByRef,
    evaluate: async (read: () => unknown) => new Function("document", `return (${read})()`)(document),
    locator: (selector: string) => ({ selector }),
    frames: () => ["main", "card"].map((frame) => ({ url: () => "about:blank", locator: (selector: string) => locator(frame, selector) })),
    screenshot: shoot("page"),
  };
  return { fake: standIn(null, parts), seen };
}
test("a snapshot read hides a password field's value and keeps the rest; a text read is the visible text", async () => {
  const { fake, seen } = formPage();
  const replies = results(await run(fake, [START, { id: 2, op: "read", args: { as: "snapshot", depth: 4 } }, { id: 3, op: "read", args: { as: "text" } }, { id: 4, op: "read", args: { as: "text", ref: "e3" } }, { id: 5, op: "read", args: { as: "text", ref: "#x" } }]));
  const snapshot = (replies[0] as { content: string }).content;
  // A field labelled as a code may hold what the owner typed in their turn.
  expect(snapshot.split("\n")).toEqual(['- main [ref=e1]:', '  - textbox "Password" [ref=e2]: (hidden by desk)', '  - textbox "Email" [ref=e3]: me@example.com', '  - textbox "Verification code" [ref=e4]: (hidden by desk)', "  - text: Welcome"]);
  expect(snapshot).not.toContain("424242");
  expect(seen.snapshots).toEqual([["page", { mode: "ai", depth: 4 }]]);
  expect(replies.slice(1, 3)).toEqual([{ url: "about:blank", content: "Welcome\nSign in" }, { url: "about:blank", content: "text of e3" }]);
  expect(replies[3]).toMatchObject({ ok: false, error: expect.stringMatching(/^bad args for read: ref:/) });
});

test("a screenshot steps its JPEG quality down until it fits, and masks credential fields in every frame, by what each field says", async () => {
  const { fake, seen } = formPage({ 70: 200_000, 50: 150_000 });
  const replies = results(await run(fake, [START, { id: 2, op: "screenshot", args: {} }, { id: 3, op: "screenshot", args: { ref: "e3" } }]));
  expect(replies[0]).toEqual({ url: "about:blank", jpeg: Buffer.alloc(150_000, 1).toString("base64") });
  expect(seen.shots.map((shot) => [shot.from, shot.options.quality])).toEqual([["page", 70], ["page", 50], ["e3", 70], ["e3", 50]]);
  const masks = seen.shots[0]!.options.mask as unknown as { frame: string; selector: string; n?: number }[];
  // The password field (0) and the verification code (2) of the main frame; never the email field (1).
  expect(masks.map((mask) => [mask.frame, mask.n])).toEqual([["main", undefined], ["main", 0], ["main", 2], ["card", undefined]]);
  const mask = masks[0]!.selector;
  for (const field of ['[autocomplete*="cc-" i]', '[autocomplete*="one-time-code" i]', 'input[type="password" i]']) expect(mask).toContain(field);
});

test("a page too detailed at every quality sends no image", async () => {
  const { fake, seen } = formPage({ 70: 150_001, 50: 150_001, 35: 150_001 });
  const replies = results(await run(fake, [START, { id: 2, op: "screenshot", args: {} }]));
  expect(replies[0]).toEqual({ url: "about:blank", tooDetailed: true });
  expect(seen.shots.map((shot) => shot.options.quality)).toEqual([70, 50, 35]);
});

test("a ref that isn't on the page fails at once, for reads and screenshots", async () => {
  const { fake, seen } = formPage();
  const replies = results(await run(fake, [START, { id: 2, op: "read", args: { as: "text", ref: "e99" } }, { id: 3, op: "read", args: { as: "snapshot", ref: "e99" } }, { id: 4, op: "screenshot", args: { ref: "e99" } }]));
  const stale = "e99 isn't on the current page. Read the page again (browser_read) for fresh refs.";
  expect(replies).toEqual([2, 3, 4].map((id) => ({ id, ok: false, error: stale })));
  expect({ snapshots: seen.snapshots, shots: seen.shots }).toEqual({ snapshots: [], shots: [] });
});

test("a text read of a page with no body, such as an SVG file, reads the root element", async () => {
  const { fake } = formPage({}, { body: null, documentElement: { textContent: "a drawing" } });
  const replies = results(await run(fake, [START, { id: 2, op: "read", args: { as: "text" } }]));
  expect(replies[0]).toEqual({ url: "about:blank", content: "a drawing" });
});

// A redirect or a prefetch can leave a page or a frame on a refused address,
// past the route. Each read checks every frame before and after it reads.
test("a frame on a refused address is blanked before a read, and one that moves there during it fails the read", async () => {
  let adUrl = "http://127.0.0.1:9000/secret";
  const blanked: string[] = [];
  const ad = { url: () => adUrl, goto: async (url: string) => void (blanked.push(adUrl), (adUrl = url)) };
  let reads = 0;
  const evaluate = async () => {
    reads += 1;
    if (reads === 2) adUrl = "http://10.0.0.1/";
    return "outer";
  };
  const fake = standIn(null, { frames: () => [{ url: () => "about:blank" }, ad], evaluate });
  const replies = results(await run(fake, [START, { id: 2, op: "read", args: { as: "text" } }, { id: 3, op: "read", args: { as: "text" } }]));
  expect(replies[0]).toEqual({ url: "about:blank", content: "outer" });
  expect(replies[1]).toEqual({ id: 3, ok: false, error: "A frame went on to a local or private address while desk read the page; desk blanked it. Read the page again." });
  expect(blanked).toEqual(["http://127.0.0.1:9000/secret", "http://10.0.0.1/"]);
});

test("a page that went on to a refused address blanks the tab, and nothing is read", async () => {
  let pageUrl = "http://127.0.0.1:9000/secret";
  const gotos: string[] = [];
  let reads = 0;
  const goto = async (url: string) => void (gotos.push(url), (pageUrl = url));
  const fake = standIn(null, { url: () => pageUrl, goto, evaluate: async () => ((reads += 1), "SECRET") });
  const replies = results(await run(fake, [START, { id: 2, op: "read", args: { as: "text" } }]));
  expect(replies[0]).toMatchObject({ id: 2, ok: false, error: expect.stringMatching(/^The page went on to a local or private address; desk blanked the tab\. localhost/) });
  expect({ gotos, reads }).toEqual({ gotos: ["about:blank"], reads: 0 });
});

// desk closes a host for any line over 1 MB, so an honest reply never comes near it.
test("a 2 MB page and a 1 MB title come back cut, well under desk's line limit", async () => {
  // A longer URL counts as refused, and its tab is blanked.
  const longUrl = `https://example.com/${"p".repeat(4_000)}`;
  const parts = { url: () => longUrl, title: async () => "t".repeat(1_000_000), evaluate: async () => "x".repeat(2_000_000) };
  const requests = [START, { id: 2, op: "navigate", args: { url: "https://example.com/" } }, { id: 3, op: "read", args: { as: "text" } }, { id: 4, op: "tabs", args: { action: "list" } }];
  const replies = await run(standIn(null, parts), requests);
  type Shown = { url: string; title: string };
  const [navigated, read, tabs] = replies.slice(1).map((reply) => (reply as { result: Shown & { content: string; tab: Shown; tabs: Shown[] } }).result);
  expect(read!.content).toHaveLength(2 * PAGE_TEXT_CAP);
  const shown = [navigated!, navigated!.tab, read!.tab, tabs!.tabs[0]!];
  for (const each of [...shown, read!]) expect(each.url).toHaveLength(500);
  for (const each of shown) expect(each.title).toHaveLength(120);
  for (const reply of replies) expect(JSON.stringify(reply).length).toBeLessThan(100_000);

  const thrown = standIn(null, { evaluate: async () => Promise.reject(new Error("e".repeat(20_000))) });
  const [, failed] = await run(thrown, [START, { id: 2, op: "read", args: { as: "text" } }]);
  expect(failed).toMatchObject({ id: 2, ok: false, error: "e".repeat(2_000) });
});

// The owner's live view: a frame a second only while someone watches.
test("watching sends a masked frame a second with the tabs, and nothing once watching ends", async () => {
  const { fake, seen } = formPage();
  const replies = await run(fake, [START, { id: 2, op: "watch", args: { on: true } }, () => Bun.sleep(1_150), { id: 3, op: "watch", args: { on: false } }, () => Bun.sleep(1_200)]);
  const frames = replies.filter((reply) => (reply as { event?: string }).event === "frame");
  expect(frames).toEqual([{ event: "frame", jpeg: Buffer.alloc(10, 1).toString("base64"), tabs: [{ id: "t1", url: "about:blank", title: "Title" }], current: "t1" }]);
  expect(replies).toContainEqual({ id: 3, ok: true, result: { watching: false } });
  expect(seen.shots.map((shot) => [shot.from, shot.options.quality])).toEqual([["page", 40]]);
  const masks = seen.shots[0]!.options.mask as unknown as { frame: string }[];
  expect(masks.map((mask) => mask.frame)).toEqual(["main", "card"]);
});

// An untrusted page can hang its own script, but must not blind the owner's view.
const liveParts = (screenshot: () => Promise<Buffer>) => ({ frames: () => [{ url: () => "about:blank", locator: (selector: string) => ({ selector }) }], screenshot });
const framesOf = (replies: unknown[]) => replies.filter((reply) => (reply as { event?: string }).event === "frame") as { tabs: unknown[] }[];

test("a tab whose page never gives its title doesn't stop the frames, and shows no title", async () => {
  const fake = standIn(null, liveParts(async () => Buffer.alloc(10, 1)));
  const stuck = () => void fake.popup({ title: () => new Promise(() => {}) });
  const replies = await run(fake, [START, stuck, { id: 2, op: "watch", args: { on: true } }, () => Bun.sleep(3_400), { id: 3, op: "watch", args: { on: false } }]);
  const frames = framesOf(replies);
  expect(frames.length).toBeGreaterThanOrEqual(2);
  expect(frames[0]!.tabs).toEqual([{ id: "t1", url: "about:blank", title: "Title" }, { id: "t2", url: "about:blank", title: "" }]);
});

test("a screenshot that never comes back costs a few frames, not the rest", async () => {
  let shots = 0;
  const shoot = () => ((shots += 1) === 1 ? new Promise<Buffer>(() => {}) : Promise.resolve(Buffer.alloc(10, 1)));
  const replies = await run(standIn(null, liveParts(shoot)), [START, { id: 2, op: "watch", args: { on: true } }, () => Bun.sleep(5_600), { id: 3, op: "watch", args: { on: false } }]);
  expect(framesOf(replies).length).toBeGreaterThanOrEqual(1);
}, 15_000);
