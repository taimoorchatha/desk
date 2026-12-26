// Keeps one WebSocket to /api/live open, reconnecting with backoff. Each
// (re)connect says which cursor the store already holds, so the server only
// replays what we missed. A close with 4401, or one before the socket opened,
// may mean the session ended: the socket asks /api/status, and if this
// browser is signed out it stops and keeps why, for the signed-out page to
// say, until another tab of this browser stores a token desk accepts.
// The store's `connection` is "lost" only while the socket waits to try
// again, so a sign-out never reads as a lost connection.
import { useSyncExternalStore } from "react";
import type { ClientFrame, ServerFrame } from "../types.ts";
import { deskFetch } from "./api.ts";
import { SESSION_KEY, sessionToken } from "./session.ts";
import type { Store } from "./store.ts";

const DEFAULT_BACKOFF_MS = [500, 1000, 2000, 5000];
const SESSION_ENDED = 4401;

export type SignedOutReason = "you-signed-out" | "expired" | "revoked";

// Kept beside each store, not in it, because store.ts belongs to another
// package this wave; a later one can move it in.
type SignOut = { reason: SignedOutReason | null; byThisPage: boolean; listeners: Set<() => void> };
const signOuts = new WeakMap<Store, SignOut>();

function signOutOf(store: Store): SignOut {
  let signOut = signOuts.get(store);
  if (!signOut) {
    signOut = { reason: null, byThisPage: false, listeners: new Set() };
    signOuts.set(store, signOut);
  }
  return signOut;
}

// Settings says when this page signs itself out, so the 4401 that follows
// reads "You signed out." rather than "signed out from elsewhere".
export function signingOutHere(store: Store, on: boolean): void {
  signOutOf(store).byThisPage = on;
}

export function signedOutReason(store: Store): SignedOutReason | null {
  return signOutOf(store).reason;
}

export function useSignedOut(store: Store): SignedOutReason | null {
  const signOut = signOutOf(store);
  const subscribe = (fn: () => void) => {
    signOut.listeners.add(fn);
    return () => signOut.listeners.delete(fn);
  };
  return useSyncExternalStore(subscribe, () => signOut.reason, () => signOut.reason);
}

// A browser can't put a header on a WebSocket, so the page's token goes in
// the URL's s parameter, which desk reads only on this upgrade.
function withSessionToken(url: string): string {
  const token = sessionToken();
  if (token === null) return url;
  const withToken = new URL(url);
  withToken.searchParams.set("s", token);
  return withToken.href;
}

// The chats this page's panes show, told to desk on every (re)connect and on
// each change, so YOLO can end in a chat no tab shows (docs/spec/yolo.md).
// Kept beside each store, as the sign-out is.
type ShownChats = { threads: string[] | null; send: ((frame: ClientFrame) => void) | null };
const shownChats = new WeakMap<Store, ShownChats>();

function shownOf(store: Store): ShownChats {
  let shown = shownChats.get(store);
  if (!shown) {
    shown = { threads: null, send: null };
    shownChats.set(store, shown);
  }
  return shown;
}

export function showingChats(store: Store, threads: string[]): void {
  const shown = shownOf(store);
  shown.threads = threads;
  shown.send?.({ type: "open", threads });
}

// The socket's scheme follows the page's, because a browser refuses ws:// from
// an https:// page: desk behind a TLS proxy or tunnel is reached over wss.
// The proxy forwards plain WebSocket to desk, whose Host/Origin/session guard
// sees the same request as before.
export function liveSocketUrl(page: { protocol: string; host: string } = location): string {
  const scheme = page.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${page.host}/api/live`;
}

export function connectLive(url: string, store: Store, opts?: { backoffMs?: number[] }): { close(): void } {
  const backoffMs = opts?.backoffMs ?? DEFAULT_BACKOFF_MS;
  let failures = 0;
  let closed = false;
  let checking = false;
  let socket: WebSocket | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function open() {
    const ws = new WebSocket(withSessionToken(url));
    socket = ws;
    let opened = false;

    ws.onopen = () => {
      opened = true;
      failures = 0;
      store.setConnection("connecting");
      const hello: ClientFrame = { type: "hello", after: store.get().cursor };
      ws.send(JSON.stringify(hello));
      store.attach((frame) => ws.send(JSON.stringify(frame)));
      const shown = shownOf(store);
      shown.send = (frame) => ws.send(JSON.stringify(frame));
      if (shown.threads) shown.send({ type: "open", threads: shown.threads });
    };

    ws.onmessage = (message) => {
      store.apply(JSON.parse(String(message.data)) as ServerFrame);
    };

    ws.onclose = (event) => {
      store.attach(null);
      shownOf(store).send = null;
      if (closed) return;
      // The browser reports a refused upgrade, such as the 401 for a session
      // that ended while desk was down, only as a close before open.
      const mayBeSignedOut = event.code === SESSION_ENDED || !opened;
      if (mayBeSignedOut) void checkSignedIn(event.reason);
      else retry();
    };
  }

  function retry() {
    store.setConnection("lost");
    const delay = backoffMs[Math.min(failures, backoffMs.length - 1)] ?? 1000;
    failures += 1;
    retryTimer = setTimeout(open, delay);
  }

  // The session the socket was opened with ended, but the browser may hold
  // another: a link opened in another tab replaces it. Only a 401 stops.
  // Expiry is told by the close reason, because the cookie ends with the
  // session and /api/status then hears no cookie; a refused upgrade has no
  // close reason, so /api/status saying so counts too.
  async function checkSignedIn(closeReason: string) {
    checking = true;
    const asked = sessionToken();
    const res = await deskFetch("/api/status").catch(() => null);
    checking = false;
    if (closed) return;
    if (res?.status !== 401) return carryOn();
    // That tab stores its token only once its page has loaded, which can be
    // after this check went out with the old one.
    if (sessionToken() !== asked) return checkSignedIn(closeReason);
    const said = await res.text();
    const expired = closeReason === "Session expired" || said === "Session expired";
    const signOut = signOutOf(store);
    signOut.reason = "revoked";
    if (expired) signOut.reason = "expired";
    if (signOut.byThisPage) signOut.reason = "you-signed-out";
    for (const fn of signOut.listeners) fn();
  }

  // Signed in after all, or again: whatever ended the old session is over.
  function carryOn() {
    const signOut = signOutOf(store);
    if (signOut.reason !== null) {
      signOut.reason = null;
      signOut.byThisPage = false;
      for (const fn of signOut.listeners) fn();
    }
    retry();
  }

  // A token another tab stores once this page is signed out, from a link
  // opened there or a sign-in, may sign this page in again. A check already
  // out sees the new token itself; a second check would reconnect twice.
  function onStorage(event: StorageEvent) {
    const isNewToken = event.key === SESSION_KEY;
    const isSignedOut = signOutOf(store).reason !== null;
    if (isNewToken && isSignedOut && !checking) void checkSignedIn("");
  }

  globalThis.addEventListener("storage", onStorage);
  open();

  return {
    close() {
      closed = true;
      globalThis.removeEventListener("storage", onStorage);
      store.attach(null);
      clearTimeout(retryTimer);
      socket?.close();
    },
  };
}
