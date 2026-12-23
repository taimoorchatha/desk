// The agent's browser, as the owner sees it (docs/spec/browser.md, BR9):
// install and remove Chromium, watch a chat's browser and close it, take it
// over and hand it back (#109), all through guarded routes that no tool can
// reach. A bus listener closes a chat's browser on Stop, archive, a move, and
// when YOLO + network ends.
import { CHROMIUM_VERSION, currentPin, install, installed, type Progress, remove } from "../browser/install.ts";
import { ownerInput } from "../browser/owner-input.ts";
import type { Sessions } from "../browser/sessions.ts";
import { browserSessions } from "../browser/tools.ts";
import type { EventData, StoredEvent } from "../types.ts";
import { type HttpDeps, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
type ThreadRequest = Request & { params: { id: string } };

export interface BrowserRouteOptions {
  // Tests pass their own, so no test ends the owner's browsers (sessions.ts
  // ends a crashed desk's leftovers as it is made) or downloads Chromium.
  sessions?: () => Sessions;
  install?: (onProgress: (progress: Progress) => void) => Promise<void>;
  watchMs?: number;
}

// Install progress goes out as live.status frames under this name, since no
// chat's reply owns it.
export const INSTALL_STATUS = { thread: "desk-browser-install", executionId: "install" };
// On disk, the shell takes about 200 MB: revision 1228's took 197 MB on macOS.
const DISK_BYTES = 200_000_000;
// The panel renews its watch; a closed tab stops renewing, and its frames stop.
const WATCH_MS = 30_000;
const MB = 1_000_000;
// What the waiting reply shows while the owner has its browser.
const OWNER_HAS_IT = "The owner has the browser";

export function createBrowserRoutes(deps: HttpDeps) {
  const options = deps.browser ?? {};
  const sessions = options.sessions ?? browserSessions;
  const runInstall = options.install ?? install;
  const watchMs = options.watchMs ?? WATCH_MS;
  // Made now, not on the first browser call, so a crashed desk's leftover
  // hosts end as desk starts.
  sessions();
  const findThread = deps.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");
  const modeBefore = deps.db.query<{ mode: string }, [string, number]>(
    "SELECT json_extract(raw, '$.data.mode') AS mode FROM events WHERE type = 'perm.mode_changed' AND thread = ? AND cursor < ? ORDER BY cursor DESC LIMIT 1",
  );
  const watching = new Map<string, ReturnType<typeof setTimeout>>();
  let installing = false;
  let lastError: string | undefined;

  // Only a browser that has the network closes when YOLO + network ends: one
  // that never had it has nothing to lose, and the next call starts it again
  // under the chat's switch as it now stands.
  function leftYoloNetwork(event: StoredEvent): boolean {
    const { mode } = event.data as EventData["perm.mode_changed"];
    if (mode === "yolo_network") return false;
    const wasYoloNetwork = modeBefore.get(event.thread, event.cursor)?.mode === "yolo_network";
    return wasYoloNetwork && sessions().hasNetwork(event.thread);
  }

  function closeReason(event: StoredEvent): string | undefined {
    if (event.type === "execution.ended") {
      const isStopped = (event.data as EventData["execution.ended"]).outcome === "stopped";
      return isStopped ? "the chat was stopped" : undefined;
    }
    if (event.type === "thread.archived") return (event.data as EventData["thread.archived"]).archived ? "the chat was archived" : undefined;
    // Its file URLs, downloads and uploads belonged to the old folder.
    if (event.type === "thread.workspace_changed") return "the chat moved to another folder";
    if (event.type === "perm.mode_changed" && leftYoloNetwork(event)) return "YOLO + network ended";
    return undefined;
  }

  deps.bus.subscribe((frame) => {
    if (frame.type !== "event") return;
    const reason = closeReason(frame.event);
    if (reason) void sessions().close(frame.event.thread, reason);
  });

  function getBrowser(): Response {
    const pin = currentPin();
    const isInstalled = installed();
    return Response.json({
      installed: isInstalled,
      version: isInstalled ? `Chrome for Testing ${CHROMIUM_VERSION}` : null,
      platform: pin?.platform ?? null,
      downloadBytes: pin?.size ?? null,
      diskBytes: DISK_BYTES,
      installing,
      error: lastError ?? null,
    });
  }

  function status(text: string) {
    deps.bus.publish({ type: "live.status", ...INSTALL_STATUS, text });
  }

  // Answers at once: a download takes minutes, longer than a request should
  // stay open. Progress, and how it ended, come as live.status frames.
  function postInstall(): Response {
    if (installing) return new Response("Chromium is already being installed.", { status: 409 });
    installing = true;
    lastError = undefined;
    let shownMb = -1;
    const onProgress = ({ received, total }: Progress) => {
      const mb = Math.floor(received / MB);
      if (mb === shownMb) return;
      shownMb = mb;
      status(`Downloading Chromium: ${mb} of ${Math.round(total / MB)} MB`);
    };
    runInstall(onProgress)
      .then(() => status(`Installed: Chrome for Testing ${CHROMIUM_VERSION}`))
      .catch((err: Error) => {
        lastError = err.message;
        status(`The install failed: ${err.message}`);
      })
      .finally(() => (installing = false));
    return Response.json({ installing: true }, { status: 202 });
  }

  // Removed before the browsers close, so a call that comes while they close
  // finds Chromium gone instead of starting one that nothing closes. closeAll
  // waits for any browser already starting.
  async function deleteBrowser(): Promise<Response> {
    if (installing) return new Response("Chromium is being installed; remove it once that ends.", { status: 409 });
    try {
      remove();
    } finally {
      await sessions().closeAll();
    }
    return Response.json({ installed: false });
  }

  // Watching keeps the browser open (sessions.ts) and its frames coming,
  // until watchMs pass with no renewal. A watch that lapses while the owner
  // has the browser hands it back: the owner's tab has gone, and the agent
  // shouldn't wait for nobody.
  function keepWatching(thread: string) {
    const browsers = sessions();
    if (!watching.has(thread)) browsers.watch(thread, (view) => deps.bus.publish({ type: "live.browser", thread, view }));
    clearTimeout(watching.get(thread));
    const expire = () => {
      watching.delete(thread);
      browsers.watch(thread, undefined);
      if (browsers.ownerHas(thread)) void handBack(thread);
    };
    watching.set(thread, setTimeout(expire, watchMs));
  }

  function postWatch(req: ThreadRequest): Response {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    keepWatching(thread);
    const browsers = sessions();
    const isOpen = browsers.hostPid(thread) !== undefined;
    return Response.json({ open: isOpen, network: isOpen && browsers.hasNetwork(thread), owner: browsers.ownerHas(thread) });
  }

  // The running reply's line says why it waits. Its execution comes from the
  // reply loop, which alone knows whether the chat is running.
  const saidHeld = new Set<string>();
  function replyStatus(thread: string, text: string) {
    const running = deps.replies.snapshots().find((frame) => frame.type === "live.snapshot" && frame.thread === thread);
    if (running?.type !== "live.snapshot") return;
    deps.bus.publish({ type: "live.status", thread, executionId: running.executionId, text });
  }

  async function handBack(thread: string): Promise<string | undefined> {
    const refusal = await sessions().handBack(thread);
    if (saidHeld.delete(thread)) replyStatus(thread, "");
    return refusal;
  }

  // The owner's turn (#109). Guarded like every route here, so only the
  // owner's own session can take a browser over or send it input.
  async function postTake(req: ThreadRequest): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const onHeld = () => {
      saidHeld.add(thread);
      replyStatus(thread, OWNER_HAS_IT);
    };
    const refusal = await sessions().takeOver(thread, onHeld);
    if (refusal) return new Response(refusal, { status: 409 });
    keepWatching(thread);
    return Response.json({ owner: true });
  }

  async function postHandBack(req: ThreadRequest): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const refusal = await handBack(thread);
    if (refusal) return new Response(refusal, { status: 409 });
    return Response.json({ owner: false });
  }

  // What the owner types is passed on and dropped: never logged, stored,
  // published or put in an answer, a refusal of a bad body included.
  async function postInput(req: ThreadRequest): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = ownerInput.safeParse(await req.json().catch(() => undefined));
    if (!body.success) return new Response("desk takes one input: a click, text, a paste, a key, a wheel scroll, back, forward, reload or an address.", { status: 400 });
    const sent = await sessions().input(thread, body.data);
    if (!sent.ok) return new Response(sent.error, { status: 409 });
    return Response.json({ done: true });
  }

  async function postClose(req: ThreadRequest): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const browsers = sessions();
    const wasOpen = browsers.hostPid(thread) !== undefined;
    await browsers.close(thread, "the owner closed it");
    return Response.json({ closed: wasOpen });
  }

  const guarded = <R extends Request>(handler: (req: R) => Response | Promise<Response>) => async (req: R, server: Server) =>
    withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  return {
    "/api/browser": { GET: guarded(getBrowser), DELETE: guarded(deleteBrowser) },
    "/api/browser/install": { POST: guarded(postInstall) },
    "/api/threads/:id/browser/watch": { POST: guarded(postWatch) },
    "/api/threads/:id/browser/close": { POST: guarded(postClose) },
    "/api/threads/:id/browser/take": { POST: guarded(postTake) },
    "/api/threads/:id/browser/hand-back": { POST: guarded(postHandBack) },
    "/api/threads/:id/browser/input": { POST: guarded(postInput) },
  };
}
