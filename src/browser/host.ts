// The browser's host (docs/spec/browser.md, "How it works"): a desk process
// inside the sandbox that drives one chat's Chromium through Playwright, taking
// one JSON request per line on stdin and answering one per line on stdout.
// Chromium runs without its own sandbox, so desk's URL checks run here too.
import { basename } from "node:path";
import { createInterface } from "node:readline";
import type { Browser, LaunchOptions, Page, Response } from "playwright-core";
import { z } from "zod";
import { isSecretEnvName } from "../sandbox/index.ts";
import { ENV_REFUSAL, isInside, realish } from "../tools/paths.ts";
import type { FieldInfo } from "./fields.ts";
import { renderSnapshot, type SnapNode } from "./page-text.ts";
import { addressAllowed, CLOSED, checkUrl, type UrlRules } from "./urls.ts";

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

function argsOf<T>(schema: z.ZodType<T>, op: string, args: unknown): T {
  const result = schema.safeParse(args);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw new Error(`bad args for ${op}: ${issue.path.join(".") || "args"}: ${issue.message}`);
}

type Session = Awaited<ReturnType<typeof start>>;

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

async function start(io: HostIo, args: z.infer<typeof startArgs>) {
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
  return { browser, page: await context.newPage(), rules };
}

// The route has already refused local URLs. This catches a public name that
// resolved to a local address (DNS rebinding); by now the request was sent,
// so it is desk's check, not a boundary.
async function checkLanding(session: Session, response: Response | null): Promise<void> {
  const server = await response?.serverAddr();
  if (!response || !server) return;
  const host = new URL(response.url()).hostname;
  if (addressAllowed(host, server.ipAddress, server.port, session.rules)) return;
  await session.page.goto("about:blank");
  throw new Error(`${host} led to the local address ${server.ipAddress}, which is closed to the browser; desk blanked the tab.`);
}

// Playwright routes only a redirect's first URL, and a page served from a
// speculation-rules prefetch skips the route, so a page or frame can still sit
// on a refused address; its request was already sent (open question 9). What
// it shows must not reach the agent: a refused frame is blanked, a refused page
// blanks the tab. The URL isn't named: a refused server may have chosen it.
// Returns how many frames were blanked.
async function blankRefused(session: Session): Promise<number> {
  const { page, rules } = session;
  // about:, data: and blob: frames load nothing from the network.
  const isRefused = (url: string) => /^(https?|file):/i.test(url) && !checkUrl(url, rules).ok;
  if (isRefused(page.url())) {
    await page.goto("about:blank");
    throw new Error(`The page went on to a local or private address; desk blanked the tab. ${CLOSED}`);
  }
  const refused = page.frames().filter((frame) => isRefused(frame.url()));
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

async function navigate(session: Session, args: z.infer<typeof navigateArgs>) {
  const { page } = session;
  let response: Response | null;
  if ("url" in args) {
    const check = checkUrl(args.url, session.rules);
    if (!check.ok) throw new Error(check.reason);
    response = await page.goto(check.url.href);
  } else if (args.go === "back") response = await page.goBack();
  else if (args.go === "forward") response = await page.goForward();
  else response = await page.reload();
  await checkLanding(session, response);
  return withoutRefused(session, async () => ({ url: page.url(), title: await page.title(), status: response?.status() ?? null }));
}

// The roles a typed value shows under, so a password's value can be hidden.
const FIELD_ROLES = ["textbox", "searchbox", "combobox", "spinbutton"];
const fieldAttributes = (el: Element) => ({ type: el.getAttribute("type") ?? undefined, autocomplete: el.getAttribute("autocomplete") ?? undefined });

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

async function read(session: Session, args: z.infer<typeof readArgs>) {
  const { page } = session;
  if (args.as === "text") {
    const content = await (args.ref ? (await byRef(page, args.ref)).innerText() : page.evaluate(PAGE_TEXT));
    return { url: page.url(), content };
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
  return { url: page.url(), content: renderSnapshot(nodes, fields) };
}

// Password fields already draw as dots; payment and one-time-code fields are
// painted over, in every frame, since card fields usually live in an iframe.
const MASKED = '[autocomplete*="cc-" i], [autocomplete*="one-time-code" i], input[type="password" i]';
const IMAGE_CAP = 150_000;

// The viewport's own pixels, never scaled, so a click's x and y match the image.
async function screenshot(session: Session, args: z.infer<typeof screenshotArgs>) {
  const { page } = session;
  for (const quality of [70, 50, 35]) {
    const options = { type: "jpeg" as const, quality, mask: page.frames().map((frame) => frame.locator(MASKED)) };
    const image = await (args.ref ? (await byRef(page, args.ref)).screenshot(options) : page.screenshot(options));
    if (image.length <= IMAGE_CAP) return { url: page.url(), jpeg: image.toString("base64") };
  }
  return { url: page.url(), tooDetailed: true };
}

const SESSION_OPS = new Map<string, (session: Session, args: unknown) => Promise<unknown>>([
  ["navigate", (session, args) => navigate(session, argsOf(navigateArgs, "navigate", args))],
  ["read", (session, args) => withoutRefused(session, () => read(session, argsOf(readArgs, "read", args)))],
  ["screenshot", (session, args) => withoutRefused(session, () => screenshot(session, argsOf(screenshotArgs, "screenshot", args)))],
]);

export async function runHost(io: HostIo): Promise<void> {
  let session: Session | undefined;
  const closeBrowser = async () => {
    await session?.browser.close();
    session = undefined;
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
    const sessionOp = SESSION_OPS.get(op);
    if (!sessionOp) throw new Error(`unknown op "${op}"`);
    if (!session) throw new Error("the browser isn't started");
    return sessionOp(session, args);
  };

  // One request at a time, in order: a hung one is desk's to time out and kill.
  const send = (reply: object) => io.write(`${JSON.stringify(reply)}\n`);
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
      // Playwright's messages carry a call log after the first line.
      send({ id: request.id, ok: false, error: (err as Error).message.split("\n")[0] });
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
