// The signed-out page (docs/spec/signin.md, "How it looks"). It stays in the
// core and fills no slot, so no package can change what it tells you. The
// button asks desk to open a window on its own screen; the owner types this
// page's code there, and the page polls until desk says how that ended.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { deskFetch } from "./api.ts";
import { keepSessionToken } from "./session.ts";
import type { SignedOutReason } from "./socket.ts";
import "./signed-out.css";

type Failure = "declined" | "wrong-code" | "timed-out" | "two-requests" | "no-window" | "too-many" | "busy";
type Screen =
  | { kind: "start" }
  | { kind: "waiting"; id: string; code: string; machine: string; asker: string; expiresInSec: number }
  | { kind: "failed"; failure: Failure; code: string; retryInSec: number }
  | { kind: "no-window"; machine: string; reason: "no-screen" | "no-peer-check" }
  | { kind: "refused"; reason: "other-user" | "desk-child" | "not-found"; user: string };

const START: Screen = { kind: "start" };

// Every answer of the sign-in routes matters, not only the 2xx ones, so this
// keeps the status beside the body. null: desk couldn't be reached.
async function post(path: string, body: unknown, keepalive = false): Promise<{ status: number; body: any } | null> {
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), keepalive };
  const res = await deskFetch(path, init).catch(() => null);
  if (!res) return null;
  return { status: res.status, body: await res.json().catch(() => null) };
}

const REASON_LINES: Record<SignedOutReason, ReactNode> = {
  "you-signed-out": "You signed out.",
  expired: "Your sign-in lasted 30 days and has ended. Sign in again to carry on.",
  revoked: (
    <>
      This browser was signed out, from Settings or with <code>desk link --revoke-all</code>.
    </>
  ),
};

// The start's answers other than 202 and 200 (signin.ts StartAnswer).
function screenFromRefusal(status: number, body: any): Screen {
  if (status === 403 && body?.error === "not-owner") return { kind: "refused", reason: body.reason, user: body.user };
  const isFailure = ["two-requests", "too-many", "busy"].includes(body?.error);
  if (isFailure) return { kind: "failed", failure: body.error, code: "", retryInSec: body.retryInSec ?? 0 };
  // 400 aborted reaches only a page that went away; anything else leaves the button to press again.
  return START;
}

export function SignedOut({ reason, pollMs = 1000 }: { reason: SignedOutReason | null; pollMs?: number }) {
  const [screen, setScreen] = useState<Screen>(START);
  // A ref, not state: a double click lands before React draws the disabled button.
  const starting = useRef(false);
  const [isStarting, setIsStarting] = useState(false);
  const waitingId = screen.kind === "waiting" ? screen.id : null;
  const waitingCode = screen.kind === "waiting" ? screen.code : "";

  // Only a click starts a request, never loading the page.
  async function start() {
    if (starting.current) return;
    starting.current = true;
    setIsStarting(true);
    const answer = await post("/api/signin", {});
    starting.current = false;
    setIsStarting(false);
    if (!answer) return;
    if (answer.status === 202) return setScreen({ kind: "waiting", ...answer.body });
    if (answer.status === 200) return setScreen({ kind: "no-window", machine: answer.body.machine, reason: answer.body.reason });
    setScreen(screenFromRefusal(answer.status, answer.body));
  }

  useEffect(() => {
    if (!waitingId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const answer = await post("/api/signin/state", { id: waitingId });
      const state = answer?.body?.state;
      // Even after Cancel: this answer came with the session's cookie, so the
      // browser is signed in whatever the page went on to show. The session's
      // other half comes only in this answer, so the page keeps it first.
      if (state === "signed-in") {
        keepSessionToken(answer?.body?.session);
        return location.reload();
      }
      if (stopped) return;
      const isGone = state === "cancelled" || state === "gone";
      if (isGone) return setScreen(START);
      const isOver = state !== undefined && state !== "waiting";
      if (isOver) return setScreen({ kind: "failed", failure: state, code: waitingCode, retryInSec: 0 });
      // A failed poll, desk restarting say, is simply asked again.
      timer = setTimeout(poll, pollMs);
    }
    timer = setTimeout(poll, pollMs);
    // Closing the tab or reloading closes the window too; keepalive lets the
    // cancel outlive the page.
    const onPageHide = () => void post("/api/signin/cancel", { id: waitingId }, true);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [waitingId, waitingCode, pollMs]);

  function cancel() {
    void post("/api/signin/cancel", { id: waitingId });
    setScreen(START);
  }

  if (screen.kind === "waiting") return <Waiting screen={screen} onCancel={cancel} />;
  if (screen.kind === "failed") return <Failed screen={screen} onTryAgain={() => setScreen(START)} />;
  if (screen.kind === "no-window") return <NoWindow screen={screen} />;
  if (screen.kind === "refused") return <Refused screen={screen} />;
  return (
    <div className="signed-out">
      <h1>desk</h1>
      <p>This browser isn't signed in to desk.</p>
      {reason && <p>{REASON_LINES[reason]}</p>}
      <button type="button" disabled={isStarting} onClick={start}>
        Sign in to desk
      </button>
      <OtherWays />
    </div>
  );
}

function Waiting({ screen, onCancel }: { screen: Extract<Screen, { kind: "waiting" }>; onCancel: () => void }) {
  return (
    <div className="signed-out">
      <h1>Check the desk window</h1>
      <p>
        A desk window has opened on <strong>{screen.machine}</strong>. It should say it was asked by <strong>{screen.asker}</strong>. Type
        this code there:
      </p>
      <p className="signin-code" aria-label={screen.code.split("").join(" ")}>
        {screen.code}
      </p>
      <p>The window closes in {minutes(Math.round(screen.expiresInSec / 60))}.</p>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      <p>Don't see it? It may be behind another window or on another desktop.</p>
      <OtherWays />
    </div>
  );
}

function OtherWays({ open = false }: { open?: boolean }) {
  return (
    <details open={open}>
      <summary>Other ways to sign in</summary>
      <p>
        Run <code>desk link</code> in a terminal on the computer desk runs on, and open the link it prints. Each link works once, within 10
        minutes. From a desk checkout, run <code>bun run dev link</code> instead.
      </p>
    </details>
  );
}

function minutes(count: number): string {
  return count === 1 ? "1 minute" : `${count} minutes`;
}

function failureCopy(screen: Extract<Screen, { kind: "failed" }>): [string, string] {
  if (screen.failure === "declined") return ["Not signed in", 'Someone pressed "Don\'t sign in" in the desk window.'];
  if (screen.failure === "wrong-code") return ["That code didn't match", `The code typed in the desk window wasn't ${screen.code}. Each window takes one try.`];
  if (screen.failure === "timed-out") return ["The window closed", "Nobody answered the desk window within 2 minutes."];
  if (screen.failure === "no-window") return ["desk couldn't open its window", "Something stopped the window from appearing on this computer."];
  if (screen.failure === "busy") return ["One moment", "desk is checking another sign-in. Try again in a few seconds."];
  if (screen.failure === "too-many") return ["Too many tries", `Try again in ${minutes(Math.ceil(screen.retryInSec / 60))}, or sign in with a link.`];
  const twoRequests = "desk cancelled both to be safe. If only you clicked Sign in, try again. If this keeps happening, something else on this computer is asking: sign in with a link.";
  return ["Two browsers asked at once", twoRequests];
}

function Failed({ screen, onTryAgain }: { screen: Extract<Screen, { kind: "failed" }>; onTryAgain: () => void }) {
  const [heading, text] = failureCopy(screen);
  return (
    <div className="signed-out">
      <h1>{heading}</h1>
      <p>{text}</p>
      <button type="button" onClick={onTryAgain}>
        Try again
      </button>
      <OtherWays />
    </div>
  );
}

// There is no Try again here: the link is the way in, so it is shown open.
function NoWindow({ screen }: { screen: Extract<Screen, { kind: "no-window" }> }) {
  const machine = <strong>{screen.machine}</strong>;
  const why =
    screen.reason === "no-screen" ? <>desk runs on {machine}, where it can't open a window.</> : "desk can't check which program is asking, so it won't open a window.";
  return (
    <div className="signed-out">
      <h1>Sign in with a link</h1>
      <p>
        {why} On {screen.reason === "no-screen" ? "that computer" : machine}, run:
      </p>
      <pre>desk link</pre>
      <p>and open the link it prints here. Each link works once, within 10 minutes.</p>
      <OtherWays open />
    </div>
  );
}

function Refused({ screen }: { screen: Extract<Screen, { kind: "refused" }> }) {
  let heading = "desk couldn't tell who is asking.";
  let text: ReactNode = "It refuses when it can't see the program at the other end. Sign in with a link.";
  if (screen.reason === "other-user") {
    heading = "This browser can't sign in.";
    text = (
      <>
        desk signs in only browsers run by the account it runs as (<strong>{screen.user}</strong>). Use that account, or run desk under this one.
      </>
    );
  }
  if (screen.reason === "desk-child") {
    heading = "This program can't sign in.";
    text = "It was started by desk itself. Open desk in your own browser.";
  }
  return (
    <div className="signed-out">
      <h1>{heading}</h1>
      <p>{text}</p>
      <OtherWays open={screen.reason === "not-found"} />
    </div>
  );
}

// desk answers only as 127.0.0.1: at localhost another user could stand in
// for desk and read whatever it set there (signin.md). So this page offers
// only the way to the real address, and asks desk nothing.
export function AtLocalhost() {
  const url = `http://127.0.0.1${location.port ? `:${location.port}` : ""}`;
  return (
    <div className="signed-out">
      <h1>desk</h1>
      <p>
        <a href={url}>Open desk at {url}</a>
      </p>
    </div>
  );
}
