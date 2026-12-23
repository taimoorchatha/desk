// The browser's host (docs/spec/browser.md, "How it works"): a desk process
// inside the sandbox that drives one chat's Chromium through Playwright, taking
// one JSON request per line on stdin and answering one per line on stdout.
// Chromium runs without its own sandbox, so desk's URL checks run here too.
import { lstatSync, statSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Browser, LaunchOptions, Page, Response } from "playwright-core";
import { z } from "zod";
import { isSecretEnvName } from "../sandbox/index.ts";
import { ENV_REFUSAL, isInside, realish } from "../tools/paths.ts";
import { FIELD_ROLES, fieldAttributes, fieldKind, type FieldInfo, fieldName, typingTarget } from "./fields.ts";
import { onPage, ownerInput, type OwnerInput } from "./owner-input.ts";
import { cleanTitle, cleanUrl, PAGE_TEXT_CAP, renderSnapshot, type SnapNode } from "./page-text.ts";
import { addTab, agentUrl, closeTab, consoleEntries, currentPage, currentTab, MAX_TABS, networkEntries, noteOwnerPages, observed, type Session, type Tab, tabTitle } from "./tabs.ts";
import { addressAllowed, CLOSED, checkUrl, isRefused, type UrlRules } from "./urls.ts";

export interface HostIo {
  launch: (options: LaunchOptions) => Promise<Browser>;
  lines: AsyncIterable<string> | Iterable<string>;
  write: (line: string) => void;
}

// No route sees WebRTC or WebTransport, so pages lose them before their own
// scripts run. The launch flag is the second half: neither is enough alone.
export const NO_WEBRTC_SCRIPT = `for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "WebTransport"]) { try { delete globalThis[name]; } catch {} }`;
export const WEBRTC_FLAG = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

const envelope = z.object({ id: z.number().int(), op: z.string(), args: z.unknown() });
const startArgs = z.object({
  chromium: z.string().min(1),
  workspace: z.string().min(1),
  readEnvFiles: z.boolean(),
  localPorts: z.array(z.number().int().min(1024).max(65535)).max(10),
});
const navigateArgs = z.union([z.object({ url: z.string().max(4096) }), z.object({ go: z.enum(["back", "forward", "reload"]) })]);
const ref = z.string().regex(/^(f\d+)?e\d+$/);
const readArgs = z.object({ as: z.enum(["snapshot", "text"]), ref: ref.optional(), depth: z.number().int().min(1).max(30).optional() });
const screenshotArgs = z.object({ ref: ref.optional() });
const clickArgs = z
  .object({
    ref: ref.optional(),
    x: z.number().int().min(0).max(1279).optional(),
    y: z.number().int().min(0).max(799).optional(),
    double: z.boolean().optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
  })
  .refine((args) => {
    const byRef = args.ref !== undefined && args.x === undefined && args.y === undefined;
    const byPoint = args.ref === undefined && args.x !== undefined && args.y !== undefined;
    return byRef || byPoint;
  }, "give ref, or x and y");
const KEYS = ["Enter", "Tab", "Shift+Tab", "Escape", "Backspace", "Delete", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"] as const;
// approvedField and approvedSite are what the owner approved on the card for a
// field that looks like a credential field; the host types only while the
// field and the site of its own frame still say so.
const typeArgs = z.union([
  z.object({ ref, text: z.string().max(10_000), key: z.enum(KEYS).optional(), approvedField: z.string().max(1_000).optional(), approvedSite: z.string().max(4096).optional() }),
  z.object({ key: z.enum(KEYS) }).strict(),
]);
const tabsArgs = z.object({ action: z.enum(["list", "new", "switch", "close"]), tab: z.string().regex(/^t([1-9]|10)$/).optional(), url: z.string().max(4096).optional() });
const consoleArgs = z.object({ after: z.number().int().min(0).optional(), errorsOnly: z.boolean().optional() });
const networkArgs = z.object({ after: z.number().int().min(0).optional(), failedOnly: z.boolean().optional() });
const saveArgs = z.object({ download: z.string().regex(/^d\d+$/), path: z.string().min(1).max(4096) });
const uploadArgs = z.object({ ref, paths: z.array(z.string().min(1).max(4096)).min(1).max(10) });
const watchArgs = z.object({ on: z.boolean() });
const ownerArgs = z.object({ on: z.boolean() });

function argsOf<T>(schema: z.ZodType<T>, op: string, args: unknown): T {
  const result = schema.safeParse(args);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw new Error(`bad args for ${op}: ${issue.path.join(".") || "args"}: ${issue.message}`);
}

// Not insideWorkspace: inside the sandbox the home folder can't be listed, so
// its hidden-path check fails for every file. The sandbox denies hidden paths
// itself, and workspaceProblem keeps every workspace clear of them.
export function fileRefusal(workspace: string, readEnvFiles: boolean) {
  return (path: string): string | undefined => {
    let real: string;
    try {
      real = realish(path);
    } catch (err) {
      return (err as Error).message;
    }
    if (!isInside(workspace, real)) return `${path} is outside the workspace (${workspace})`;
    // Both names, so a link to a .env and a .env linking elsewhere are refused alike.
    const isSecretEnv = [path, real].some((name) => isSecretEnvName(basename(name)));
    if (isSecretEnv && !readEnvFiles) return `${path} is a .env file: ${ENV_REFUSAL}`;
    return undefined;
  };
}

async function start(io: HostIo, args: z.infer<typeof startArgs>): Promise<Session> {
  const rules: UrlRules = { localPorts: args.localPorts, fileRefusal: fileRefusal(args.workspace, args.readEnvFiles) };
  // An empty profile in TMPDIR, the chat's own temp folder: never a persistent
  // context, the owner's Chrome, or a browser desk didn't start.
  const browser = await io.launch({ executablePath: args.chromium, headless: true, chromiumSandbox: false, args: [WEBRTC_FLAG] });
  // Blocking service workers keeps every request in front of the route below.
  const viewport = { width: 1280, height: 800 };
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, acceptDownloads: true, serviceWorkers: "block", permissions: [], javaScriptEnabled: true });
  await context.addInitScript(NO_WEBRTC_SCRIPT);
  await context.route(() => true, (route) => (checkUrl(route.request().url(), rules).ok ? route.continue() : route.abort("accessdenied")));
  await context.routeWebSocket(() => true, (socket) => {
    const check = checkUrl(socket.url().replace(/^ws/, "http"), rules);
    if (check.ok) socket.connectToServer();
    else socket.close({ code: 1008, reason: check.reason.slice(0, 120) });
  });
  // Saving never writes a .env file, whatever the owner's switch for reading them.
  const session: Session = { browser, context, rules, saveRefusal: fileRefusal(args.workspace, false), tabs: [], current: "", downloads: [], owner: false, ownerUrls: new Set() };
  context.on("page", (page) => void addTab(session, page));
  session.current = addTab(session, await context.newPage())!.id;
  return session;
}

// The route has already refused local URLs. This catches a public name that
// resolved to a local address (DNS rebinding); by now the request was sent,
// so it is desk's check, not a boundary.
async function checkLanding(session: Session, response: Response | null): Promise<void> {
  const server = await response?.serverAddr();
  if (!response || !server) return;
  const host = new URL(response.url()).hostname;
  if (addressAllowed(host, server.ipAddress, server.port, session.rules)) return;
  await currentPage(session).goto("about:blank");
  throw new Error(`${host} led to the local address ${server.ipAddress}, which is closed to the browser; desk blanked the tab.`);
}

// Playwright routes only a redirect's first URL, and a page served from a
// speculation-rules prefetch skips the route, so a page or frame can still sit
// on a refused address; its request was already sent (open question 9). What
// it shows must not reach the agent: a refused frame is blanked, a refused page
// blanks the tab. The URL isn't named: a refused server may have chosen it.
// Returns how many frames were blanked.
async function blankRefused(session: Session): Promise<number> {
  const { rules } = session;
  const page = currentPage(session);
  if (isRefused(page.url(), rules)) {
    await page.goto("about:blank");
    throw new Error(`The page went on to a local or private address; desk blanked the tab. ${CLOSED}`);
  }
  const refused = page.frames().filter((frame) => isRefused(frame.url(), rules));
  // A frame can detach while it is blanked; then there is nothing left to show.
  for (const frame of refused) await frame.goto("about:blank").catch(() => undefined);
  return refused.length;
}

// Checked before and after, so nothing read while a frame sat on a refused
// address comes back.
async function withoutRefused<T>(session: Session, work: () => Promise<T>): Promise<T> {
  await blankRefused(session);
  const result = await work();
  const blanked = await blankRefused(session);
  if (blanked > 0) throw new Error("A frame went on to a local or private address while desk read the page; desk blanked it. Read the page again.");
  return result;
}

const pageUrl = (session: Session, page: Page) => cleanUrl(agentUrl(session, page.url()));

async function navigate(session: Session, args: z.infer<typeof navigateArgs>) {
  const page = currentPage(session);
  let response: Response | null;
  if ("url" in args) {
    const check = checkUrl(args.url, session.rules);
    if (!check.ok) throw new Error(check.reason);
    response = await page.goto(check.url.href);
  } else if (args.go === "back") response = await page.goBack();
  else if (args.go === "forward") response = await page.goForward();
  else response = await page.reload();
  await checkLanding(session, response);
  return withoutRefused(session, async () => ({ url: pageUrl(session, page), title: cleanTitle(await page.title()), status: response?.status() ?? null }));
}

// Playwright would wait its 30 s for a ref that isn't there, past desk's time
// limit, which kills the host and the agent's browser with it.
async function byRef(page: Page, ref: string) {
  const locator = page.getByRef(ref);
  if ((await locator.count()) === 0) throw new Error(`${ref} isn't on the current page. Read the page again (browser_read) for fresh refs.`);
  return locator;
}

// An SVG or XML file has no body, and its root element has no innerText.
const PAGE_TEXT = () => {
  const root = document.body ?? document.documentElement;
  return (root as HTMLElement | null)?.innerText ?? root?.textContent ?? "";
};

// desk closes a host whose reply line passes 1 MB, so a large page is cut here.
// Twice desk's own cap, so safeContent still has more than it keeps, even
// after it strips control characters, and adds its note when it cuts.
const HOST_TEXT_CAP = 2 * PAGE_TEXT_CAP;

async function read(session: Session, args: z.infer<typeof readArgs>) {
  const page = currentPage(session);
  if (args.as === "text") {
    const content = await (args.ref ? (await byRef(page, args.ref)).innerText() : page.evaluate(PAGE_TEXT));
    return { url: pageUrl(session, page), content: content.slice(0, HOST_TEXT_CAP) };
  }
  const options = { mode: "ai" as const, depth: args.depth };
  const json = await (args.ref ? (await byRef(page, args.ref)).ariaSnapshotJSON(options) : page.ariaSnapshotJSON(options));
  const nodes = (Array.isArray(json) ? json : [json]) as (SnapNode | string)[];
  const fields: Record<string, FieldInfo> = {};
  const findFields = async (list: (SnapNode | string)[]) => {
    for (const node of list) {
      if (typeof node === "string") continue;
      if (node.ref && FIELD_ROLES.includes(node.role)) fields[node.ref] = await page.getByRef(node.ref).evaluate(fieldAttributes);
      await findFields(node.children ?? []);
    }
  };
  await findFields(nodes);
  return { url: pageUrl(session, page), content: renderSnapshot(nodes, fields).slice(0, HOST_TEXT_CAP) };
}

// Password fields already draw as dots; payment and one-time-code fields are
// painted over, in every frame, since card fields usually live in an iframe.
const MASKED = '[autocomplete*="cc-" i], [autocomplete*="one-time-code" i], input[type="password" i]';
const IMAGE_CAP = 150_000;

// The viewport's own pixels, never scaled, so a click's x and y match the image.
async function screenshot(session: Session, args: z.infer<typeof screenshotArgs>) {
  const page = currentPage(session);
  for (const quality of [70, 50, 35]) {
    const options = { type: "jpeg" as const, quality, mask: page.frames().map((frame) => frame.locator(MASKED)) };
    const image = await (args.ref ? (await byRef(page, args.ref)).screenshot(options) : page.screenshot(options));
    if (image.length <= IMAGE_CAP) return { url: pageUrl(session, page), jpeg: image.toString("base64") };
  }
  return { url: pageUrl(session, page), tooDetailed: true };
}

// Playwright would wait 30 s for an element that never becomes clickable, past
// the session's limit, which kills the host and the agent's browser with it.
const ACTION_TIMEOUT = 5_000;

async function click(session: Session, args: z.infer<typeof clickArgs>) {
  const page = currentPage(session);
  const options = { button: args.button ?? "left", clickCount: args.double ? 2 : 1 };
  const act = async () => {
    if (args.ref) await (await byRef(page, args.ref)).click({ ...options, timeout: ACTION_TIMEOUT });
    else await page.mouse.click(args.x!, args.y!, options);
    return { clicked: true };
  };
  return withoutRefused(session, () => observed(session, act));
}

export const CREDENTIAL_REFUSAL = "desk doesn't let the agent type into password, one-time-code or payment fields. Ask the owner to do this step (browser_type with askOwner).";

async function type(session: Session, args: z.infer<typeof typeArgs>) {
  const page = currentPage(session);
  if (!("ref" in args)) {
    const press = async () => {
      await page.keyboard.press(args.key);
      return { pressed: args.key };
    };
    return withoutRefused(session, () => observed(session, press));
  }
  const target = await byRef(page, args.ref);
  const field = await target.evaluate(typingTarget);
  const kind = fieldKind(field);
  if (kind === "refused") throw new Error(CREDENTIAL_REFUSAL);
  const name = fieldName(field);
  const isApproved = args.approvedField === name && args.approvedSite === field.site;
  if (kind === "asked" && !isApproved) return withoutRefused(session, async () => ({ ask: { field: name, site: field.site } }));
  const act = async () => {
    if (field.tag === "select") await target.selectOption({ label: args.text }, { timeout: ACTION_TIMEOUT });
    else await target.fill(args.text, { timeout: ACTION_TIMEOUT });
    if (args.key) await target.press(args.key, { timeout: ACTION_TIMEOUT });
    return { typed: name };
  };
  return withoutRefused(session, () => observed(session, act));
}

// A tab's URL and title come from the page, except a tab that sits on a refused
// address: its title came from a server the browser shouldn't have reached.
async function describeTab(session: Session, tab: Tab) {
  const url = tab.page.url();
  if (isRefused(url, session.rules)) return { id: tab.id, url: "(a local or private address, closed to the browser)", title: "" };
  return { id: tab.id, url: cleanUrl(agentUrl(session, url)), title: cleanTitle(await tabTitle(tab)) };
}

const tabNumber = (tab: Tab) => Number(tab.id.slice(1));

async function tabs(session: Session, args: z.infer<typeof tabsArgs>) {
  const named = session.tabs.find((t) => t.id === args.tab);
  const missing = `There is no tab ${args.tab}.`;
  if (args.action === "new") {
    if (session.tabs.length >= MAX_TABS) throw new Error(`At most ${MAX_TABS} tabs can be open; close one first.`);
    // Checked before the tab opens, so a refused URL leaves no empty tab behind.
    const check = args.url ? checkUrl(args.url, session.rules) : undefined;
    if (check?.ok === false) throw new Error(check.reason);
    session.current = addTab(session, await session.context.newPage())!.id;
    if (args.url) await navigate(session, { url: args.url });
  } else if (args.action === "switch") {
    if (!named) throw new Error(missing);
    session.current = named.id;
  } else if (args.action === "close") {
    const tab = args.tab ? named : currentTab(session);
    if (!tab) throw new Error(missing);
    if (session.tabs.length === 1) throw new Error("This is the only tab. Close the browser with browser_close.");
    await tab.page.close();
    // The page's own close event does this too; doing it here doesn't depend on its timing.
    closeTab(session, tab);
  }
  const sorted = [...session.tabs].sort((a, b) => tabNumber(a) - tabNumber(b));
  return { tabs: await Promise.all(sorted.map((tab) => describeTab(session, tab))), current: session.current };
}

const SAVE_WAIT_MS = 5_000;

// desk has checked the path already. The copy happens here, inside the
// sandbox, so a download a command swapped for a link to a file the chat can't
// read is refused by the sandbox, not followed by desk's own process.
async function saveDownload(session: Session, args: z.infer<typeof saveArgs>) {
  const entry = session.downloads.find((d) => d.id === args.download);
  if (!entry) throw new Error(`There is no download ${args.download}.`);
  const refusal = session.saveRefusal(args.path);
  if (refusal) throw new Error(refusal);
  if (lstatSync(args.path, { throwIfNoEntry: false })) throw new Error(`${args.path} already exists; pick a new name.`);
  await Promise.race([entry.done, sleep(SAVE_WAIT_MS)]);
  if (entry.state === "downloading") throw new Error(`${entry.id} is still downloading; save it again in a moment.`);
  if (entry.state === "failed") throw new Error(`${entry.id} failed: ${entry.error}`);
  await entry.download.saveAs(args.path);
  return { saved: args.path, size: entry.size };
}

const UPLOAD_CAP = 50 * 1024 * 1024;

// Files only: Playwright uploads a whole folder to a folder picker, which
// would carry its .env files past the per-path check.
async function upload(session: Session, args: z.infer<typeof uploadArgs>) {
  let total = 0;
  for (const path of args.paths) {
    const refusal = session.rules.fileRefusal(path);
    if (refusal) throw new Error(refusal);
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error(`${path} isn't a file; desk uploads files only.`);
    total += stat.size;
  }
  if (total > UPLOAD_CAP) throw new Error("These files come to more than 50 MB, desk's limit for one upload.");
  const page = currentPage(session);
  await withoutRefused(session, async () => (await byRef(page, args.ref)).setInputFiles(args.paths, { timeout: ACTION_TIMEOUT }));
  return { uploaded: args.paths.map((path) => basename(path)) };
}

// The owner's live view (browser.md, "Watching the agent's browser"): the page,
// its tabs and which is current, a frame a second while someone watches.
// Never sent to the model. Nothing is blanked for it, so watching never changes
// the agent's page; a tab on a refused address just sends no frame.
const FRAME_MS = 1_000;
// While the owner has the browser (#109), five a second so typing feels live,
// and unmasked: the owner sees the fields as the page draws them, dots for a
// password. These frames are never stored or sent to the model either; the
// agent's own screenshots keep their masks.
const OWNER_FRAME_MS = 200;
const FRAME_QUALITY = 40;
// desk refuses a line over 1 MB, which would close the browser.
const FRAME_CAP = 500_000;
// A frame that takes longer is dropped, so a stuck page can't stop the frames.
const FRAME_LIMIT_MS = 3_000;

async function liveFrame(session: Session, masked: boolean) {
  const tab = session.tabs.find((t) => t.id === session.current);
  if (!tab || isRefused(tab.page.url(), session.rules)) return undefined;
  const mask = masked ? tab.page.frames().map((frame) => frame.locator(MASKED)) : [];
  const image = await tab.page.screenshot({ type: "jpeg", quality: FRAME_QUALITY, mask });
  if (image.length > FRAME_CAP) return undefined;
  const tabs = await Promise.all(session.tabs.map((t) => describeTab(session, t)));
  return { event: "frame", jpeg: image.toString("base64"), tabs, current: session.current };
}

// The owner's input goes through desk's own checks: an address opens by the
// agent's URL rules, and a refused page is blanked as for the agent.
async function ownerTurn(session: Session, input: OwnerInput): Promise<void> {
  if (input.kind === "open") return void (await navigate(session, { url: input.url }));
  if (input.kind === "go") return void (await navigate(session, { go: input.go }));
  if (input.kind !== "click") return onPage(currentPage(session), input);
  // A sign-in often opens its own window; the owner's view follows it, as a browser would.
  const { opened } = await observed(session, async () => (await onPage(currentPage(session), input), {}));
  if (opened.length > 0) session.current = opened.at(-1)!;
}

const SESSION_OPS = new Map<string, (session: Session, args: unknown) => Promise<object>>([
  ["navigate", (session, args) => {
    const parsed = argsOf(navigateArgs, "navigate", args);
    return observed(session, () => navigate(session, parsed));
  }],
  ["read", (session, args) => withoutRefused(session, () => read(session, argsOf(readArgs, "read", args)))],
  ["screenshot", (session, args) => withoutRefused(session, () => screenshot(session, argsOf(screenshotArgs, "screenshot", args)))],
  ["click", (session, args) => click(session, argsOf(clickArgs, "click", args))],
  ["type", (session, args) => type(session, argsOf(typeArgs, "type", args))],
  ["tabs", (session, args) => tabs(session, argsOf(tabsArgs, "tabs", args))],
  ["console", async (session, args) => {
    const { after, errorsOnly } = argsOf(consoleArgs, "console", args);
    return { entries: consoleEntries(currentTab(session), after, errorsOnly) };
  }],
  ["network", async (session, args) => {
    const { after, failedOnly } = argsOf(networkArgs, "network", args);
    return { entries: networkEntries(currentTab(session), after, failedOnly) };
  }],
  // The owner's turn (#109): an input's answer says nothing of what was sent.
  ["owner", async (session, args) => {
    const { on } = argsOf(ownerArgs, "owner", args);
    if (!on) noteOwnerPages(session);
    return { owner: (session.owner = on) };
  }],
  ["input", async (session, args) => {
    if (!session.owner) throw new Error("The owner hasn't taken over this browser, so desk sent the page nothing.");
    await ownerTurn(session, argsOf(ownerInput, "input", args));
    noteOwnerPages(session);
    return { done: true };
  }],
  ["save_download", (session, args) => saveDownload(session, argsOf(saveArgs, "save_download", args))],
  ["upload", (session, args) => upload(session, argsOf(uploadArgs, "upload", args))],
]);

export async function runHost(io: HostIo): Promise<void> {
  const send = (reply: object) => io.write(`${JSON.stringify(reply)}\n`);
  let session: Session | undefined;
  let frames: ReturnType<typeof setInterval> | undefined;
  let capturing = false;
  let watching = false;
  const sendFrame = async () => {
    if (!session || capturing) return;
    capturing = true;
    // A page that is navigating or closing misses a frame; the next one comes soon after.
    const frame = await Promise.race([liveFrame(session, !session.owner).catch(() => undefined), sleep(FRAME_LIMIT_MS).then(() => undefined)]);
    capturing = false;
    if (frame) send(frame);
  };
  const scheduleFrames = () => {
    clearInterval(frames);
    const ms = session?.owner ? OWNER_FRAME_MS : watching ? FRAME_MS : undefined;
    frames = ms === undefined ? undefined : setInterval(() => void sendFrame(), ms);
  };
  const closeBrowser = async () => {
    const closing = session;
    watching = false;
    session = undefined;
    scheduleFrames();
    await closing?.browser.close();
  };
  const handle = async (op: string, args: unknown): Promise<unknown> => {
    if (op === "start") {
      await closeBrowser();
      session = await start(io, argsOf(startArgs, op, args));
      return { started: true };
    }
    if (op === "close") {
      await closeBrowser();
      return { closed: true };
    }
    if (op === "watch") {
      const { on } = argsOf(watchArgs, op, args);
      watching = on;
      scheduleFrames();
      return { watching: on };
    }
    const sessionOp = SESSION_OPS.get(op);
    if (!sessionOp) throw new Error(`unknown op "${op}"`);
    if (!session) throw new Error("the browser isn't started");
    const result = await sessionOp(session, args);
    if (op === "owner") scheduleFrames();
    // Every result names the tab it leaves the agent on.
    const tab = session.tabs.find((t) => t.id === session!.current);
    return { ...result, tab: tab ? { ...(await describeTab(session, tab)), of: session.tabs.length } : null };
  };

  // One request at a time, in order: a hung one is desk's to time out and kill.
  for await (const line of io.lines) {
    let request: z.infer<typeof envelope>;
    try {
      request = envelope.parse(JSON.parse(line));
    } catch {
      send({ id: null, ok: false, error: "desk's browser host takes one JSON request per line: {id, op, args}" });
      continue;
    }
    try {
      send({ id: request.id, ok: true, result: await handle(request.op, request.args) });
    } catch (err) {
      // Playwright's messages carry a call log after the first line. A page's
      // script can throw its own: desk refuses an error over 10,000 characters.
      send({ id: request.id, ok: false, error: (err as Error).message.split("\n")[0]!.slice(0, 2_000) });
    }
  }
  // desk closed stdin, or died: Chromium goes with the host.
  await closeBrowser();
}

export async function runHostOnStdio(): Promise<void> {
  const { chromium } = await import("playwright-core");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  await runHost({ launch: (options) => chromium.launch(options), lines, write: (line) => process.stdout.write(line) });
}

// Dev mode bundles this file and runs it directly with `bun --no-env-file`.
if (import.meta.main) {
  await runHostOnStdio();
  process.exit(0);
}
