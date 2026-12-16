// Keeps one WebSocket to /api/live open, reconnecting with backoff. Each
// (re)connect says which cursor the store already holds, so the server only
// replays what we missed. A close with 4401, or one before the socket opened,
// may mean the session ended: the socket asks /api/status, and if this
// browser is signed out it stops and keeps why, for the signed-out page to say.
// The store's `connection` is "lost" only while the socket waits to try
// again, so a sign-out never reads as a lost connection.
import { useSyncExternalStore } from "react";
import type { ClientFrame, ServerFrame } from "../types.ts";
import { deskFetch } from "./api.ts";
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

export function connectLive(url: string, store: Store, opts?: { backoffMs?: number[] }): { close(): void } {
  const backoffMs = opts?.backoffMs ?? DEFAULT_BACKOFF_MS;
  let failures = 0;
  let closed = false;
  let socket: WebSocket | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function open() {
    const ws = new WebSocket(url);
    socket = ws;
    let opened = false;

    ws.onopen = () => {
      opened = true;
      failures = 0;
      store.setConnection("connecting");
      const hello: ClientFrame = { type: "hello", after: store.get().cursor };
      ws.send(JSON.stringify(hello));
      store.attach((frame) => ws.send(JSON.stringify(frame)));
    };

    ws.onmessage = (message) => {
      store.apply(JSON.parse(String(message.data)) as ServerFrame);
    };

    ws.onclose = (event) => {
      store.attach(null);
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
    const res = await deskFetch("/api/status").catch(() => null);
    if (closed) return;
    if (res?.status !== 401) return retry();
    const said = await res.text();
    const expired = closeReason === "Session expired" || said === "Session expired";
    const signOut = signOutOf(store);
    signOut.reason = "revoked";
    if (expired) signOut.reason = "expired";
    if (signOut.byThisPage) signOut.reason = "you-signed-out";
    for (const fn of signOut.listeners) fn();
  }

  open();

  return {
    close() {
      closed = true;
      store.attach(null);
      clearTimeout(retryTimer);
      socket?.close();
    },
  };
}
