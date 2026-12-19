// The browser's host (docs/spec/browser.md, "How it works"): a desk process
// inside the sandbox that drives one chat's Chromium through Playwright, taking
// one JSON request per line on stdin and answering one per line on stdout.
// Chromium runs without its own sandbox, so desk's URL checks run here too.
import { createInterface } from "node:readline";
import type { Browser, LaunchOptions, Response } from "playwright-core";
import { z } from "zod";
import { insideWorkspace } from "../tools/paths.ts";
import { addressAllowed, checkUrl, type UrlRules } from "./urls.ts";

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

function argsOf<T>(schema: z.ZodType<T>, op: string, args: unknown): T {
  const result = schema.safeParse(args);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw new Error(`bad args for ${op}: ${issue.path.join(".") || "args"}: ${issue.message}`);
}

type Session = Awaited<ReturnType<typeof start>>;

async function start(io: HostIo, args: z.infer<typeof startArgs>) {
  const fileRefusal = (path: string) => {
    try {
      insideWorkspace(args.workspace, path, "read", args.readEnvFiles);
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  };
  const rules: UrlRules = { localPorts: args.localPorts, fileRefusal };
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
  return { url: page.url(), title: await page.title(), status: response?.status() ?? null };
}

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
    if (op !== "navigate") throw new Error(`unknown op "${op}"`);
    if (!session) throw new Error("the browser isn't started");
    return navigate(session, argsOf(navigateArgs, op, args));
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
