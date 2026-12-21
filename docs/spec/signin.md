# Sign-in spec: signing in without a terminal

Status: built, 2026-12-17: SA to SF and SH are merged, with SJ beneath them; SG (Apple Events) is not built. See "As built" before "Done means". Drafted 2026-12-16.

**Why:** the owner said "the login is not intuitive on the UI." Today a signed-out browser shows "run `desk link` in a terminal and open the link it prints." That works if you started desk yourself in a terminal you can see. It fails in the two ways the owner actually uses desk:
- **The dev desk starts with `DESK_NO_OPEN=1`.** It runs in a background session whose terminal the owner never sees, so the printed link is out of sight too.
- **A new tab, a second browser or a cleared cookie** means finding a terminal, typing a command and copying a link.

On top of that, sessions never expire and there is no sign-out (#11, tonight.md O10). The session cookie was also shared across ports; branch `owner/n9-cookie-per-port` fixes that with `desk_session_<port>`, and this spec assumes it has merged.

**The goal:** a signed-out page with one "Sign in to desk" button. desk then opens a small window on the computer it runs on and asks you to type a four-letter code the page shows. Type it and the browser is signed in. Where desk can't open a window (a server, an SSH session), the page says so and `desk link` still works. Dev mode opens your browser already signed in. Each sign-in lasts 30 days, and you can sign out one browser or all of them.

**Read first:** `docs/principles.md`, `CLAUDE.md`, `docs/spec/m1.md` (package C, the guard), `docs/spec/release-v0.1.md` (U, and V's notes on `desk link`), `docs/spec/m3.md` (the sandbox model), `docs/spec/cloud.md` (decision 1, FD, FN), `docs/spec/tonight.md` (O9, O10, the guard-rail list), `src/http/guard.ts`, `src/http/link.ts`, `src/serve.ts`, `src/dev.ts`, `src/web/app.tsx`.

## The security line this keeps

desk can run shell commands, so a session is code execution on the owner's machine. These must stay true:
- **desk binds 127.0.0.1 only**, and every request passes the guard's Host, Origin and body checks, in that order.
- **desk answers only as `127.0.0.1`, never as `localhost`.** desk listens on 127.0.0.1 alone, so another user can listen on `[::1]:4141`, and browsers try `::1` first for `localhost`. That user's server would then be the origin `http://localhost:4141`: it would get any cookie desk set for `localhost` and could read its `localStorage`. So the guard drops `localhost:<port>` from its allowed Hosts and Origins (421 and 403), and no session is ever made for that name. The static page, if opened at `localhost`, shows only "Open desk at http://127.0.0.1:4141" as a link. Everything desk prints or opens already uses 127.0.0.1.
- **Every request except the sign-in ones needs a session.** The sign-in routes skip only the session check, never Host, Origin or JSON. `GET /auth/callback`, where the browser comes back after the OAuth sign-ins desk starts (ChatGPT, connectors), is the fourth route that needs no session (the owner approved it on 2026-12-18, for both). Its handler (`src/http/oauth-callback.ts`) calls `guard.checkSignedOut` for the Host check, then needs the one-time state of a pending sign-in that the owner's session started within 10 minutes and that is still live; the state works once, and PKCE binds the code to a verifier that never leaves desk. It never makes a desk session or sets a cookie.
- **A website can't sign in or put up a window.** Its requests carry its own Origin, which the guard refuses (403). It can't read desk's answers either, because desk sends no CORS headers.
- **Another user on the same computer can't sign in.** Before desk opens a window or redeems a link, it finds the program at the other end of the connection and refuses unless it runs as the owner's user (the peer check, package SB). If the check can't work on this machine at all, desk says so at start-up, shows no window, and lets a link work without it, as today (see the self-test).
- **A command desk runs can't sign in.** On macOS the sandbox already blocks every connection to localhost (retested in review, with network on: `127.0.0.1`, `localhost`, `127.1`, `0.0.0.0` and `::ffff:127.0.0.1` all fail). On Linux, with network on, the sandbox shares the host's network, so the peer check also refuses any program that desk itself started.
- **A program that forwards connections counts as whoever runs it.** The peer check sees only the last hop. Docker Desktop (a container reaching `host.docker.internal`, likely but untested), an `ssh -L` or `-R` tunnel, VS Code's port forwarding and the like run as the owner, so anything they forward passes. Through one, a stranger can make the window appear, use up that program's tries (not the browser's: tries are counted per asking program) and cancel the owner's request. They can't finish a request: that needs the owner to type its code into the window. So the window names the program that asked, read from the kernel, never from the request (see "The peer check"). **Hidden holders (G188):** over `ssh -L` on Ubuntu 24.04 and other distros the holder is sshd's per-login process. It isn't dumpable, so the kernel hides both its `exe` and its `fd` folder from the owner. When no visible process holds the socket, the check treats every owner-uid process whose `fd` folder it can't read as a possible holder (approved by the owner on 2026-12-21). It refuses (`desk-child`) if any of them descends from desk, and refuses (`not-found`) if it can't follow any of them to pid 1. Otherwise it passes, and the window names the asker "ssh tunnel or another hidden program". Sandboxed commands run in their own pid namespace under bwrap, so a hidden one still shows desk in its lineage.
- **Not covered, and disclosed: another user squatting desk's port while desk is stopped.** While desk isn't running, another user can listen on 127.0.0.1:4141 and serve a page that looks like desk. A browser that visits it sends desk's cookie, and the page can read desk's `localStorage` (SH's second token), because it is the same origin. That user can then call the real desk with them once it starts, since ordinary requests don't run the peer check. Nothing in sign-in can stop a browser sending its cookie. Open question 11 weighs a per-request owner check.
- **Out of scope, as everywhere:** a program that runs as the owner, outside the sandbox, and a browser extension allowed to reach 127.0.0.1. Either can already read `~/.desk` or desk's page. 1Password's 2024 disclosure says the same about its own browser link. No local scheme stops that kind of program. That includes desk's own server code after a self-edit: a dev desk the agent changed runs as the owner, unsandboxed.

## How it looks, screen by screen

The signed-out page stays in the core (`src/web/signed-out.tsx`, moved out of `app.tsx`), as `SignedOut` is today. It never fills a slot, so a package can't change what the sign-in screen tells you. Every button is a real `<button>`. The code is shown large, in the monospace font, with `aria-label` spelling it letter by letter.

**1. Signed out.** Shown when `/api/status` answers 401.

> **desk**
> This browser isn't signed in to desk.
> [ **Sign in to desk** ]
> ▸ Other ways to sign in

Opening "Other ways to sign in" shows:

> Run `desk link` in a terminal on the computer desk runs on, and open the link it prints. Each link works once, within 10 minutes. From a desk checkout, run `bun run dev link` instead.

The page never starts a request by itself: not on load, not on Try again, only on a click of this button. The button disables itself on the first click, so a double click can't start two requests and cancel both.

When the guard said why the old session ended, one line goes above the button:
- after Sign out: "You signed out."
- when the session expired: "Your sign-in lasted 30 days and has ended. Sign in again to carry on."
- when the live socket was closed with code 4401: "This browser was signed out, from Settings or with `desk link --revoke-all`."

**2. Waiting for the window.** Shown after the button, when desk opened its window.

> **Check the desk window**
> A desk window has opened on **taimoors-mac**. It should say it was asked by **Google Chrome**. Type this code there:
> **BKTW**
> The window closes in 2 minutes.
> [ Cancel ]
> Don't see it? It may be behind another window or on another desktop. ▸ Other ways to sign in

The machine and the asker come back with the request (see Routes). Naming the machine matters through a tunnel, where the window opens on the box, not on the computer the browser runs on. Naming the asker lets the owner match the window to this page.

The page asks for the request's state every second. Cancel, closing the tab or reloading the page (on `pagehide`, a `keepalive` fetch) cancels the request and closes the window. A poll that gets `cancelled` or `gone` (for example after the page came back from the back-forward cache) goes back to screen 1 with no message.

**3. Signed in.** The page reloads into desk. There's no extra screen.

**4. When it doesn't work.** Each of these screens has a [ **Try again** ] button, which goes back to screen 1, and the "Other ways to sign in" disclosure.

| State | Heading | Text |
|---|---|---|
| `declined` | Not signed in | Someone pressed "Don't sign in" in the desk window. |
| `wrong-code` | That code didn't match | The code typed in the desk window wasn't BKTW. Each window takes one try. |
| `timed-out` | The window closed | Nobody answered the desk window within 2 minutes. |
| `two-requests` | Two browsers asked at once | desk cancelled both to be safe. If only you clicked Sign in, try again. If this keeps happening, something else on this computer is asking: sign in with a link. |
| `no-window` | desk couldn't open its window | Something stopped the window from appearing on this computer. |
| `too-many` | Too many tries | Try again in N minutes, or sign in with a link. |
| `busy` | One moment | desk is checking another sign-in. Try again in a few seconds. |

**5. desk can't open a window here.** Shown when there's no screen to show the window on: a server, an SSH session, a background service, or another user at the screen. This screen has no Try again button; the link is the way in, so the disclosure is open from the start.

> **Sign in with a link**
> desk runs on **cloud-1**, where it can't open a window. On that computer, run:
> `desk link`
> and open the link it prints here. Each link works once, within 10 minutes.

"cloud-1" is the machine's host name, from `os.hostname()`.

The same screen, with "desk can't check which program is asking, so it won't open a window" in place of the first line, is shown when the peer check's start-up self-test failed (see "The peer check").

**6. Refused.** Shown when the peer check fails. The text follows the reason:
- `other-user`: **This browser can't sign in.** desk signs in only browsers run by the account it runs as (**taimoor**). Use that account, or run desk under this one.
- `desk-child`: **This program can't sign in.** It was started by desk itself. Open desk in your own browser.
- `not-found`: **desk couldn't tell who is asking.** It refuses when it can't see the program at the other end. Sign in with a link. (The disclosure is open.)

## The pairing request

### Routes

The sign-in routes live in a new guard-rail file, `src/http/signin.ts`. Their handlers, and `/setup`'s, ask the guard for its signed-out check (`guard.checkSignedOut`): Host, Origin and JSON, and no session. Every other handler asks for `guard.check`, which needs a session on every path. The guard never picks by the path: Bun routes on the path as it was sent but hands the handler a normalised `req.url` (a backslash becomes a slash, `..` climbs), so a request can read as `/api/signin` and reach another route's handler. A GET to one of these paths has no handler, so it still needs a session. They are all POSTs, so a page on another origin can't trigger them without failing the Origin check.

| Route | Body | Returns |
|---|---|---|
| `POST /api/signin` | `{}` | 202 `{id, code, expiresInSec: 120, machine, asker}`: the window is open. `asker` is the name the window shows.<br>200 `{window: false, machine}`: no window can be shown here (screen 5).<br>403 `{error: "not-owner", reason, user}` (screen 6).<br>409 `{error: "two-requests"}`.<br>429 `{error: "too-many" \| "busy", retryInSec}`. |
| `POST /api/signin/state` | `{id}` | `{state}`: one of `waiting`, `signed-in`, `declined`, `wrong-code`, `timed-out`, `cancelled`, `two-requests`, `no-window`, or `gone` for an id desk doesn't know. `signed-in` comes with the session's `Set-Cookie`. |
| `POST /api/signin/cancel` | `{id}` | `{ok: true}`. Closes the window if it is still open. |

- **The id and the code are kept apart**, as RFC 8628 does.
  - **The code** is what you see and type. It isn't a secret: someone who reads it over your shoulder or in a screen share gains nothing.
  - **The id** is 32 random bytes, in hex. Only the page that clicked the button gets it, and only a request that carries it can collect the session. desk compares it in constant time.
- **The session goes out once.** The session row is made at that poll, not when the code is typed. The first state poll after a correct code gets `signed-in` and the cookie, and the request is forgotten. Any other final state is kept for 30 s so a slow poll can read it, then forgotten.
- **The id never goes in a URL.** The state and cancel routes take it in the JSON body, so it can't reach history, logs or a `Referer`.
- **An answer belongs to one window.** Each window's answer settles only the request that opened it. An answer that arrives after its request ended (cancelled by a second start, timed out, revoked) is dropped, even if the code is right. A window that is slow to close can't sign in the next request.

### Order of checks in `POST /api/signin`

1. **The guard:** Host, Origin, JSON.
2. **Can desk open a window here, and did the peer check's self-test pass?** If not, answer screen 5 at once. This is cheap and reveals only the host name. The checks are under "The window".
3. **The peer check, one at a time.** If one is already running, answer 429 `busy`. Running one at a time stops a flood of requests from starting a flood of `lsof` processes. A peer that fails gets 403. Another user who sends requests back to back can keep desk `busy` and stall the button. That is denial of service only, and `desk link` is unaffected. Reading sockets through libproc in-process, as `src/sandbox/processes.ts` already reads the process table, would make each check take milliseconds and shrink this; SB1 may choose it over `lsof`.

   If the request was aborted while the check ran (`req.signal`), desk stops here and opens no window: the connection the check looked at may now belong to someone else.
4. **Rate limits:** at most 3 starts a minute and 12 an hour, counted per asking program (its executable's path, from the kernel), after the peer check. So another user can't use up the owner's tries, and neither can a forwarder: Docker's tries are not Chrome's. code-server allows 2 a minute and 12 an hour. A start over either limit gets 429 `too-many`.
5. **One request at a time.** If a request is still waiting, both are cancelled: the old window closes, the old page sees `two-requests`, and the new start gets 409. This is the simplest rule that can't be raced. If something else starts a request just after you, neither of you is signed in, and you both see why. A request whose code has already been typed isn't waiting, so a start that lands while desk checks the answer gets 429 `busy` instead.
6. **Create the request and open the window.** The request expires after 120 s. desk kills the window process at 125 s if it is still open.

### Codes

- **The code** is four letters from `BCDFGHJKLMNPQRSTVWXZ`, which leaves out vowels (so no words) and look-alikes, as RFC 8628 §6.1 suggests. That gives 160,000 codes.
- **The code is never guessed by an attacker.** You type it, from your own page, into desk's own window. So it only needs to tell one waiting request from another, not to resist guessing.
- **Comparing:** desk compares case-insensitively, after removing spaces and dashes.
- **One try per window.** A wrong code ends the request with `wrong-code`. A stray keystroke can't sign anything in, because it would have to type the right four letters.
- **The typed text is compared, then dropped.** It is never logged, stored, sent to the page or put in an error. The window takes focus, so it can catch keystrokes meant for another app, a password included, and shows them as plain text until it closes. Per-program rate limits cap how often a forwarder can make that happen.

### Why you type the code rather than press Allow

- **People approve prompts without reading them.** Microsoft dropped Approve or Deny for "number matching" for that reason.
- **The window takes keyboard focus.** In the research tests on this Mac, a plain Allow or Deny dialog was answered within seconds by something other than a deliberate click: keystrokes meant for another window, or the sandbox. Several came back as Allow.
- **The text-field dialogs in those tests all timed out empty,** which fails the code check, as it should.

### What each party can do

| Who | What they can do | What stops them |
|---|---|---|
| A website, in any browser | Open desk's page in a tab or popup, which is harmless. Send requests, which are refused. Rebind a DNS name to 127.0.0.1. Trick a click onto Sign in in a popup. | The Origin check (403), and the Host check (421) for a rebound name. No CORS headers, so it can't read an answer. EG's framing check stops desk running inside another page. A tricked click only starts a request for the owner's own browser: it still needs the code typed, and the session lands in a browser whose answers the site can't read. |
| A page on another local port (a dev server) | The same as a website. It also receives desk's cookies, because cookies ignore ports. It can set a cookie named `desk_session_4141` with a narrower `Path`, which the browser sends first. | Origin check. Package SH makes a leaked cookie useless on its own. The guard tries every cookie of desk's name, so a planted one can't shadow the real one. |
| Another user on this computer | Send any Origin from `curl`. Open a leaked `desk link` URL. Keep desk `busy`. Listen on `[::1]:4141` and wait for a browser at `localhost:4141`. Listen on 127.0.0.1:4141 while desk is stopped. | The peer check refuses them before any window opens or any link is redeemed. `lsof` can't see other users' sockets without root, so "no peer found" counts as "not the owner". `busy` is denial of service only. desk never makes a session for `localhost`. Squatting while desk is stopped is not covered (see the top). |
| A forwarder run as you (Docker Desktop, an ssh tunnel, a port forward) | Pass the peer check for whoever is behind it. Open the window, use up its own tries, cancel your request. Show you a page saying "type BKTW in the desk window" for a request it started. | It can't finish a request unless you type its code. The window names the program that asked ("Docker", "ssh"), and says to type only a code from desk's own page. Its tries are counted apart from your browser's. |
| A command desk runs, on macOS | Show its own dialogs, including a fake "desk" one, timed by spotting the real window's `osascript` in `ps`. Read every process's arguments. Possibly script other apps through Apple Events, or post keystrokes, if the app that launched desk has Automation or Accessibility permission (untested; open question 4). | The sandbox blocks 127.0.0.1, with network off or on, so it can never hold an id. `open` failed inside the sandbox in the review's test; Apple Events were not tested. Typing into the real window only helps or spoils the owner's own request. A fake window gains nothing: the real one only ever asks for the code the page shows, and that code is useless to anyone but that page. The code is never in any process's arguments. A command that drives another app into running something has left the sandbox; that is SG's hole, not a sign-in one. |
| A command desk runs, on Linux | With network on, reach 127.0.0.1:4141, and abstract unix sockets such as X11's. | The peer check refuses any process whose ancestors include desk. bwrap's pid namespace keeps every sandboxed process under desk, even after a double fork. A command that gets out through X11 or a session bus on an abstract socket is no longer under desk; that is a sandbox hole (open question 8), not a sign-in one. |
| Code inside desk's own process (a package with server code) | Call desk's port. | desk's own pid is refused as `desk-child`. Code in desk's process can mint sessions directly anyway, so this is a tripwire, not a wall. |
| Someone watching your screen | Read the code. | The code is useless without the id, which only your page holds. |
| A program running as you, unsandboxed, or a browser extension | Anything. | Out of scope (see the top). |

## The peer check

`src/http/client-process.ts`, a new guard-rail file. (Not `peer.ts`: `src/http/peers.ts` already exists, for chats talking to chats.)

```ts
export type Peer = { ok: true; asker: string } | { ok: false; reason: "other-user" | "desk-child" | "not-found" };
export async function checkPeer(req: Request, server: Server<unknown>): Promise<Peer>;
```

- **Finding the program on the other end.** The connecting port comes from `server.requestIP(req)`.
  - **macOS:** run `lsof -nP -iTCP@127.0.0.1:<port> -sTCP:ESTABLISHED -Fpun`. desk's own side of the connection matches too, so keep only the entries whose name is `127.0.0.1:<port>->127.0.0.1:<desk port>`; those belong to the client. The research run took about 0.48 s.
  - **Linux:** read `/proc/net/tcp`, and `/proc/net/tcp6` for a dual-stack client, which appears there as `::ffff:127.0.0.1`. Find the row whose local address is `127.0.0.1:<port>` and whose remote address is desk's port. That row gives the uid and the socket inode. Then find the pids by scanning `/proc/<pid>/fd` of the owner's processes for `socket:[<inode>]`, as `ss -p` does. This is untested on a real box; SB2 tests it in CI.
  - **Only from 127.0.0.1.** The lookup goes by port and takes the client's address to be 127.0.0.1. A client that reaches desk from another address of the machine (its LAN address, or any 127.x on Linux) could use the port of another program's connection to desk, and be judged, named and counted as that program. So unless `server.requestIP(req)` gives 127.0.0.1, desk refuses as `not-found` before it looks anything up. A browser, an ssh tunnel and Docker's forwarder all arrive from 127.0.0.1. (As built: `onlyFromLoopback` in `signin.ts`, wrapped around `checkPeer` in `serve.ts`.)
  - **Every holder counts.** After a fork, several processes can hold the same socket. Each one must pass; if any fails, refuse. If the holders run different programs, refuse as `not-found`: a browser's connection is held by one program, and the window can name only one.
  - **By absolute path.** desk runs `/usr/sbin/lsof`, never `lsof` from `PATH`, so nothing put on desk's `PATH` can answer for the kernel.
- **A self-test at start-up.** desk opens one connection to its own port from its own process and checks it. The answer must be `desk-child` with desk's own pid. If it isn't (no `lsof`, no `/proc`, or desk itself runs inside something that hides sockets, such as another tool's sandbox), desk prints why. Then the button shows screen 5 with the self-test line, and `/setup` skips the peer check, as it does today, so the owner is never locked out. Without the self-test, a broken check would refuse every browser on both paths, and screen 6 would blame another user.
- **Refuse unless both hold, for every holder:**
  - the uid equals `process.getuid()`;
  - neither the pid nor any of its ancestors is desk. desk's own process is refused too: nothing real signs desk in from inside desk, and tests pass a fake peer check instead. Use `processTable()` from `src/sandbox/processes.ts` on macOS, and the `PPid` lines of `/proc/<pid>/status` on Linux.
  - If no peer is found, refuse. A process desk can't inspect counts as not found.
- **A browser desk opens must not be desk's child.** On Linux, `xdg-open` with no browser running starts the browser under desk, and the ancestry rule would then refuse that browser until it restarts. Detaching, with `setsid -f xdg-open <url>`, would hand the browser to init, which a sandboxed command can't do: bwrap's pid namespace has its own init, under desk. But that command line carries the code, so as built (VA) desk opens nothing on Linux and prints the link (see "Dev mode and opening the browser"). On macOS `open` and `osascript`'s `open location` both ask launchd to start the browser, so it is never desk's child.
- **Why ancestry is enough on Linux but not on macOS.** On Linux, bwrap's pid namespace keeps a double-forked process under desk. On macOS a double fork hands the process to launchd, so ancestry alone would miss it. There the sandbox's localhost block is the defence, and ancestry only catches the rare command desk runs unsandboxed.
- **Swapping connections gains nothing.** If the client closes its connection before the check and another program reuses its port, the check sees that program, but desk writes the answer, with the id, on the original connection, which is gone.
- **When it runs:** only when minting a session, never on ordinary requests (invariant 5). That means `POST /api/signin` and `GET /setup`. Putting it on `/setup` too makes a leaked `desk link` URL useless to anyone but the owner's own programs. A leak could come from `ps` showing `open <url>`, a log, or the printed line. Through a tunnel it protects only the box: see Remote desks.
- **The asker's name**, shown in the window, on screen 2 and in Settings, comes from the client process's executable, never from the request: `proc_pidpath` on macOS, `/proc/<pid>/exe` on Linux. It is the name of the outermost `.app` in that path ("Google Chrome", "Safari", "Docker"), else the file name ("ssh", "curl"), cut to 40 characters of letters, digits, spaces, dots and dashes. A User-Agent says whatever the sender likes; the kernel doesn't. Safari's requests come from WebKit's networking service, which lives in no `.app`, so `com.apple.WebKit.Networking` is shown as "Safari (WebKit)". SB1 records the name each browser on the golden-path list gets.

## The window

`src/http/signin-dialog.ts`, a new guard-rail file:

```ts
export function canShowWindow(): boolean;
export function showSignInWindow(opts: { port: number; asker: string }): { answer: Promise<"timed-out" | "declined" | "no-window" | { code: string }>; close(): void };
```

desk runs the window program directly, outside the sandbox. It runs no model input: the script is fixed, and the text goes in as arguments, never spliced into a script. The code is never among those arguments: any process running as the owner, a sandboxed one included, can read the arguments of desk's processes with `ps`. desk runs it by absolute path: `/usr/bin/osascript`, and zenity or kdialog only from `/usr/bin` or `/bin`. A program found on `PATH` could be one a command planted, and desk would run it unsandboxed and believe its answer.

### On macOS

- **Can desk open one?** Only when both hold:
  - `/dev/console` belongs to the owner, which means the owner is the user at the screen. Under fast user switching, at the login window, or over SSH with nobody signed in at the screen, it belongs to someone else. This reads a file and starts no process, so it runs on every start.
  - desk itself runs in the owner's screen session: `launchctl managername` says `Aqua`. A desk started from an SSH login or as a launch daemon says `Background` or `System`, and its windows can't reach the screen even when the owner sits at it. This can't change while desk runs, so it is checked once at start-up.
  - Otherwise the page shows screen 5.
- **The window**, sent to `osascript` on stdin, with the text and title as arguments:

  ```applescript
  on run argv
    set reply to display dialog (item 1 of argv) with title (item 2 of argv) default answer "" buttons {"Don't sign in", "Sign in"} default button "Sign in" cancel button "Don't sign in" with icon caution giving up after 120
    if gave up of reply then return "timed-out"
    return "code:" & (text returned of reply)
  end run
  ```

  SD1 checks that `osascript - <args>` reads the script from stdin. If it doesn't, SD1 passes one `-e` per line instead.
- **"Sign in" is the default button.** Return after typing the code sends it. Stray keys can't produce the right code, so the default does no harm.
- **Reading the answer:**
  - exit 0 with `code:…` is the typed code;
  - `timed-out` is a timeout;
  - error −128 (Don't sign in) is `declined`;
  - any other failure is `no-window`.
- **Tested on this Mac (macOS 14.4.1)** in the research:
  - a process with no terminal can show the dialog without any permission prompt;
  - the dialog comes to the front and takes focus;
  - `giving up after` returns on time.

### On Linux

- **Can desk open one?** Only when `DISPLAY` or `WAYLAND_DISPLAY` is set in desk's environment and `zenity` or `kdialog` is on `PATH`. Otherwise the page shows screen 5.
- **zenity, if present:**

  ```
  zenity --entry --no-markup --title "desk (port 4141)" --text "<text>" --ok-label "Sign in" --cancel-label "Don't sign in" --timeout 120
  ```

  It exits 0 with the typed text, 1 for Don't sign in, and 5 for a timeout. But GTK also exits 1 when it can't open the display (a stale `DISPLAY` in tmux after an `ssh -X` login ended, say), and that must read as `no-window`, not as someone pressing Don't sign in. So an exit 1 counts as `declined` only when it came after the window was up for at least a second and stderr has no "cannot open display"; otherwise `no-window`. SD2 records zenity's real exit and stderr for an unset and a dead `DISPLAY`, and fixes the rule to match.
- **Otherwise kdialog:**

  ```
  kdialog --title "desk (port 4141)" --inputbox "<text>" ""
  ```

  It has no timeout, so desk kills it at 120 s.
- **Not `notify-send -A`:** a notification can't take typed text, and the freedesktop spec lets a server ignore actions.
- **Disclosed:** on X11 any client in the session can fake input and read the screen, so there the window means "someone in this desktop session". Wayland doesn't allow that, but only for a native Wayland window: with `DISPLAY` also set, zenity may open through XWayland, where X11 clients can type into it. So when `WAYLAND_DISPLAY` is set, desk starts zenity with `GDK_BACKEND=wayland`. With network on, a sandboxed command may be such a client (see "What the sandbox means for sign-in"). It still can't sign anything in for itself, since its own requests are refused, but it can type into a terminal, which is the larger problem.

### The window's text

Title: **desk (port 4141)**. The port tells a dev desk and the real one apart.

> A browser wants to sign in to desk on port 4141.
>
> Asked by: Google Chrome
>
> Type the code shown on desk's own page, at 127.0.0.1:4141. If you didn't just click "Sign in to desk" there, or "Asked by" isn't your browser, press Don't sign in.

The window never asks for a password and never asks you to run anything. SECURITY.md should say so, so that a window asking for either is known to be fake. A fake window can't be stopped: a sandboxed command can show one (tested again in review). It gains nothing, because the only thing the real window asks for is useless to anyone but the page that holds the id.

### When there's no screen

| Where desk runs | What happens |
|---|---|
| A Linux server, a systemd user service, or a container | No `DISPLAY`, so the page shows screen 5 with the host name. `desk link` there signs a browser in. |
| A Mac reached over SSH, nobody at the screen | `/dev/console` isn't the owner's, so screen 5. |
| A Mac over SSH while the owner is also signed in at its screen | A desk started from the SSH login isn't in the screen session (`managername` isn't `Aqua`), so screen 5. A desk the owner started at the screen opens its window there. Anyone at that screen sees it, but they don't have the code. Untested; SD1 checks both. |
| desk started with `ssh -X` | `DISPLAY` points through the forward, so zenity opens on the owner's own screen. That's fine. If the SSH login ends, `DISPLAY` goes stale: zenity fails, which reads as `no-window` (see Linux above). |
| The dev desk in a background session or tmux, on the owner's Mac | Started from a terminal app at the screen, it inherits `Aqua`, so the window opens. A tmux server first started over SSH stays `Background` for good, so screen 5. SD1 checks both, plus a desk started by the owner's usual background session. |
| desk inside another tool's sandbox (for example, started by an AI coding tool that sandboxes its commands) | `osascript` or `lsof` may be refused there. A refused window is `no-window`; a peer check that can't see sockets fails the start-up self-test, so screen 5, and `desk link` still works. |
| The Mac's screen is locked | `/dev/console` is still the owner's, so the window opens behind the lock and times out after 2 minutes. Only a browser reaching desk through a tunnel can be in this state, and screen 2 names the machine. |

## Remote desks (cloud.md)

- **C1's direct tab.** The laptop already signs the tab in with `ssh <box> desk link` (FD commit 1). On the box, the connection comes from the owner's own `sshd` session process, so the peer check passes. If that tab is signed out later, the button shows screen 5 naming the box. Once FD lands, that screen adds: "On your laptop's desk: Settings → Machines → cloud-1 → Open."
- **The tunnel** keeps `Host: 127.0.0.1:<port>`, so nothing in the guard widens. A tunnel opened by another user on the box fails the peer check.
- **But the box can't see past the tunnel.** Any user or program on the laptop that can reach the tunnel's local port arrives at the box as the owner's `sshd`, and passes the box's peer check. They still need a session or a link code. The code FD opens on the laptop is never in a process's arguments, where another user on the laptop could read it and redeem it through the tunnel first: macOS doesn't hide other users' arguments (`/bin/ps` is setuid root; audit A1-4), and Linux's `/proc` shows them unless mounted with `hidepid`. VA's `openInBrowser` hands the link to `osascript` on stdin on macOS, and on Linux prints it for the owner to open. Open question 10, answered.
- **C4's gateway** signs nothing in on the boxes. The browser only ever talks to the laptop's desk.
- **FN (phone over a tailnet).** There the connection comes from `tailscaled`, which runs as root, so the peer check refuses both the button and `/setup`. FN must say how a phone signs in (open question 6).
- **Cookies cross ports.** The laptop's browser sends `desk_session_4141` to a box's tunnelled port too. The per-port name stops two desks overwriting each other's cookie, but not the sending. Package SH makes a cookie useless on its own, so SH should land before C1 (open question 5).

## Sessions

- **Lifetime: 30 days from sign-in, fixed.** The cookie gets `Max-Age=2592000`. The guard's lookup adds `AND expires_at > ?`, which costs the same however long the history. Expired rows are deleted at start-up and at each new sign-in.
- **Every cookie of desk's name is tried.** A page on another 127.0.0.1 port can plant a `desk_session_4141` cookie with a narrower `Path`, and the browser sends it before the real one. Today's `readCookie` takes the first, so the planted one would lock the owner out after every sign-in. The guard tries each value with that name, at most four, and the request passes if any is a live session.
- **Existing sessions:** the migration sets `expires_at` to `created_at` plus 30 days, so sessions older than that end. N9 already asks everyone to sign in once more.
- **Sessions stay out of the event log,** as since M1. A session token is a secret for one machine, and the log is copied between machines (cloud.md lists "sending browser sessions between machines" as out of scope).
- **Each session records** its browser name, how it was made (`window` or `link`) and when it ends, so Settings can list them. Its public id is the first 16 hex characters of the token hash.
- **`/setup` in a browser that is already signed in** replaces that session: it deletes the row the cookie names, then makes a new one. So dev mode's auto-open never piles up rows, and with SH a browser that lost its second token gets a fresh pair instead of being stuck with a cookie that no longer works alone.
- **Sign-out:** `POST /api/sign-out` deletes this browser's row, clears the cookie (`Max-Age=0`) and closes this browser's live sockets with code 4401.
- **Revoking:** `POST /api/sessions/revoke {id}` or `{all: true}` deletes those rows and closes their sockets with 4401. `{all: true}` signs this browser out too. It also ends any sign-in request whose session hasn't been collected yet, waiting or already answered, and voids the unused `desk link` code, deleting `setup-code`: "everywhere" has to include a sign-in that is half done, or a leaked link redeemed a minute later undoes it.
- **"Everywhere" means this desk.** Each desk keeps its own sessions: the dev desk, the real one and each cloud box. The copy says "every browser signed in to this desk", and `--revoke-all` names the port it acted on.
- **Revoking doesn't stop work already started.** A reply that a revoked browser started keeps running; stop it from its thread. Requests already past the guard finish. This is disclosed in Settings' help line, not changed: replies have one owner (invariant 4), and sessions don't own them.
- **Closing sockets:** the guard keeps a list of listeners for "sessions ended". `live.ts` registers one and keeps each socket's token hash and expiry in `ws.data`. When a socket closes with 4401, the client fetches `/api/status` again and lands on screen 1.
- **No socket slips past a revoke.** The guard checks the session before `server.upgrade`, but the socket only joins `live.ts`'s list in `open`, a moment later. A revoke in that gap would miss it. So `open` looks the token hash up once more (one indexed lookup) and closes with 4401 if the row is gone.
- **Expiry closes sockets too.** The guard checks expiry only when a request arrives, and a live socket makes none after its upgrade, so one opened on day 29 would stream forever. At the upgrade `live.ts` sets one timer that closes the socket with 4401 when its session ends. A timer can't wait 30 days: Node treats any delay over 2^31−1 ms (about 24.8 days) as 1 ms, and Bun follows Node, so a socket opened on day 1 would close at once and reconnect in a loop. The timer waits at most one day; when it fires early it checks the expiry and sets itself again. One timer per socket costs nothing on the request path.
- **`GET /api/sessions`** returns `[{id, browser, method, createdAt, expiresAt, current}]` for Settings.
- **`desk link --revoke-all`:** `link.sock` gains `POST /revoke-all`, which does exactly what `{all: true}` does. The command prints "Signed out 3 browsers. Run `desk link` to sign one in again." With no desk running, it says so, as `desk link` does.

### Settings → Browsers

A `settings.section` contribution in a new `src/web/packages/settings/browsers.tsx`, or next to `settings.tsx` if EM hasn't moved it yet:

> **Browsers signed in**
> | Chrome · this browser | signed in with the desk window, 3 Dec | ends 2 Jan | [ Sign out ] |
> | Safari | signed in with a link, 14 Dec | ends 13 Jan | [ Sign out ] |
>
> [ Sign out everywhere ]
> Each sign-in lasts 30 days. `desk link --revoke-all` does the same as Sign out everywhere, from a terminal.

"Sign out everywhere" asks once: "Sign out every browser signed in to this desk, this one included?" with **Sign out everywhere** and **Cancel**. The help line adds: "Replies already running keep going; stop them from their threads."

## How `desk link` still works

- **Unchanged:** the command, the 0600 socket, one unused link at a time, 10 minutes, and the URL format `http://127.0.0.1:<port>/setup?code=<64 hex>`. cloud.md's FD reads the code out of exactly that output.
- **Changed:** `/setup` now runs the peer check, replaces a session the browser already has, and records the method `link` and the asker's name.
- **`bun run dev link`** still asks the dev desk.
- **The start-up line** (`desk: open http://…`) is still printed. With the peer check on `/setup`, a code in a log or in `ps` output is useless to other users. Open question 7 covers whether to stop printing it.

## Dev mode and opening the browser

- **`bun run dev` opens your browser signed in, once.**
  - After the first desk answers `/api/status`, `dev.ts` asks the dev desk's `link.sock` for a fresh link with `requestLink` from `link.ts`, and opens it with VA's `openInBrowser` (below).
  - Restarts after a code change never open another tab.
  - `DESK_DEV_NO_OPEN=1` turns this off.
  - The child keeps `DESK_NO_OPEN=1` (package.json's script), so the restarted desk never opens a tab itself.
- **The code is never in an opener's arguments** (audit A1-4, corrected as built in VA). macOS shows every user's arguments (`/bin/ps` is setuid root), and so does Linux's `/proc` unless it is mounted with `hidepid`. The peer check would refuse another user who read the code, but the code shouldn't reach them at all. VA's `openInBrowser` (`src/cli/open.ts`) hands the link to `/usr/bin/osascript` on stdin (`open location`), and launchd opens the browser, which is never desk's child. `desk open` and `desk remote open` use it; SF moves `serve.ts` and `dev.ts` to it, and the audit test then has one browser-open site. Jupyter's 0600 redirect file isn't used: `open file.html` opens whatever app handles `.html`, which may be an editor, and on Linux a snap browser can't read a file in a hidden folder.
- **On Linux nothing opens the browser:** `xdg-open` and the browser it starts both take the link as an argument, so `openInBrowser` prints the link instead, and V's "not done" for Linux stays open. SF2 (Packages) planned `setsid -f xdg-open`, which would put the code back in an argument.

## What the sandbox means for sign-in

The owner asked how the sandbox works. In short, as it bears on sign-in (m3.md has the whole model):
- **macOS (Seatbelt).** Every command runs under a profile that starts from `(deny default)`, allows reading the system and the workspace, and hides home and `~/.desk`.
  - **Network:** off means no sockets at all. On means outbound to remote addresses only. Localhost and unix sockets stay closed either way, so a command can't reach desk's port or `link.sock`.
  - **Mach services:** every one is allowed except the pasteboard. So a command can show its own dialogs (tested).
  - **Apple Events:** it may be able to script other apps through Apple Events if the app that launched desk (kitty, Terminal) has Automation or Accessibility permission. That is untested, so nothing was triggered; package SG would close it.
- **Linux (bubblewrap).** Home is replaced by an empty folder, with the workspace and toolchains bound back in.
  - **Network off:** a private network namespace with nothing in it.
  - **Network on:** the host's network, loopback included. So a command can reach 127.0.0.1:4141, and the peer check's ancestry rule is what refuses it there.
  - **X11:** with network on, the abstract X11 socket is reachable too. Whether a command can draw or type on the screen then depends on the X server's access control, which is untested.

## Packages

Each commit has at most 150 lines of code and 150 of tests, with tests and typecheck green. Every package here edits guard-rail files, so **every commit needs the owner's approval**, as tonight.md's rules say. The "Guard rails edited" column names them.

`src/http/signin.ts`, `src/http/client-process.ts`, `src/http/signin-dialog.ts` and the new `src/http/sessions.ts` become guard rails: SA1 adds `sessions.ts` and SB1 adds the other three to `GUARD_RAILS` in `src/sandbox/index.ts`. Each mints or ends sessions, or decides who may. `test/sandbox/audit.test.ts` (the spawn allow-list) counts as a guard rail too, because m3 Rule 1 depends on it.

| Pkg | Commit | What | Guard rails edited | Code / tests (est.) |
|---|---|---|---|---|
| **SA** sessions that end | SA1 | Migration `guard-003-session-expiry`, which adds `expires_at` (`browser` and `method` came with SB3's `guard-002-session-browser`), with existing rows set to `created_at` + 30 days. The expiry in `check`, `Max-Age` on the cookie, `signOut(token)`, `revoke(id \| "all")`, `listSessions(token)`, the "sessions ended" listeners, expired rows deleted at start, and every cookie of desk's name tried. Also adds `src/http/sessions.ts` to `GUARD_RAILS`. | `guard.ts`, `src/sandbox/index.ts` | 85 / 130 |
| | SA2 | `src/http/sessions.ts`: `GET /api/sessions`, `POST /api/sign-out`, `POST /api/sessions/revoke`. `live.ts` keeps the token hash per socket, looks it up again in `open`, closes with 4401, and sets the day-capped expiry timer. serve.ts wiring. | `sessions.ts` (new), `serve.ts`, `live.ts` | 100 / 130 |
| | SA3 | `link.sock` `POST /revoke-all`, `requestRevokeAll`, and the `--revoke-all` flag on `desk link`. | `link.ts`, `main.ts` | 40 / 60 |
| | SA4 | Settings → Browsers, and the client turning a 4401 close into screen 1 with its reason line. | none | 110 / 120 |
| **SB** who is asking | SB1 | `client-process.ts` on macOS (`/usr/sbin/lsof`, `processTable` ancestry, one program per connection) and the start-up self-test. `GUARD_RAILS` gains the three new files; the spawn audit allows `lsof` in `client-process.ts`. | `src/sandbox/index.ts`, `test/sandbox/audit.test.ts`, `client-process.ts` (new) | 100 / 120 |
| | SB2 | `client-process.ts` on Linux (`/proc/net/tcp` and `tcp6`, fd scan, `PPid` walk). Tests run in Linux CI, and are skipped on macOS. | `client-process.ts` | 80 / 100 |
| | SB3 | `/setup` runs the peer check, keeps a session the browser already has, and records the method and browser name. | `guard.ts` (`redeem` gains `{browser, method}`); the `setup` handler in `routes.ts` | 40 / 90 |
| **SC** the pairing request | SC1 | `signin.ts`: the pure request machine, with the clock, peer check, window and random source passed in. It covers codes, one request at a time, both cancelled on a second start, expiry, one-at-a-time peer checks, stopping when the request was aborted, rate limits per asking program, stale answers dropped, final states and the one-time session. | `signin.ts` (new) | 130 / 150 |
| | SC2 | The three routes, the guard's no-session list (`/api/signin`, `/state`, `/cancel`, `/setup`), `localhost` dropped from the guard's and `dev.ts`'s allowed hosts, and the wiring in `serve.ts`. | `signin.ts`, `guard.ts`, `serve.ts`, `dev.ts` | 75 / 130 |
| **SD** the window | SD1 | `signin-dialog.ts` on macOS: the `/dev/console` check, `/usr/bin/osascript`, reading the answer, `close()`. The spawn audit allows `osascript`. | `signin-dialog.ts` (new), `test/sandbox/audit.test.ts` | 70 / 80 |
| | SD2 | Linux: the display check, zenity (from `/usr/bin` or `/bin`, `GDK_BACKEND=wayland` under Wayland, a failed display read as `no-window`), then kdialog with desk's own timeout. The spawn audit allows them. | `signin-dialog.ts`, `test/sandbox/audit.test.ts` | 70 / 90 |
| **SE** the signed-out page | SE1 | `src/web/signed-out.tsx` with screens 1, 2 and 3: start on a click only, the button disabled after it, the polling loop, and Cancel. `app.tsx` renders it. | none | 120 / 140 |
| | SE2 | Screens 4, 5 and 6 (6 by reason), the reason lines, cancel on `pagehide`, `cancelled` and `gone` back to screen 1, the link to 127.0.0.1 when opened at `localhost`, and the "Other ways to sign in" disclosure. | none | 90 / 120 |
| **SF** opening the browser | SF1 | `dev.ts` opens a fresh link once, after the first start, unless `DESK_DEV_NO_OPEN=1`. | `dev.ts` | 35 / 60 |
| | SF2 | `desk` on Linux opens with `setsid -f xdg-open` when there's a display, and so does `dev.ts`. The spawn audit's browser-open exception grows to match. | `serve.ts`, `test/sandbox/audit.test.ts` | 15 / 30 |
| **SG** Apple Events closed (optional) | SG1 | The seatbelt profile denies `mach-lookup` of `com.apple.coreservices.appleevents`. A test: `osascript -e 'tell application "Finder" to get name'` fails inside the sandbox, while `git`, `bun`, `rg` and `open -R` still work. Build only if open question 4 says yes. | `src/sandbox/seatbelt.ts` | 5 / 40 |
| **SH** a second, origin-scoped token (O9) | SH1 | Each session gets a second token, whose hash is stored beside the first. The guard requires both: the cookie, plus `X-Desk-Session` (or `?s=` on the live socket, as M7's preview does). `/setup` redirects to `/#s=<token>`, and the state route returns it in its body. | `guard.ts`, `signin.ts`, `sessions.ts` | 70 / 120 |
| | SH2 | The client: the token is read from the fragment, stored in `localStorage` (which each origin has to itself), and sent by `api.ts` and `socket.ts`. | none | 50 / 80 |

### Build order

| Step | Packages | Needs |
|---|---|---|
| 1 | SA1 to SA3 · SB1 and SB2 (parallel: SA owns `guard.ts`, SB owns `client-process.ts`) | N9 merged |
| 2 | SB3 · SC1 · SD1, SD2 · SA4 | SA1, SB1 |
| 3 | SC2 · SF | SB3, SC1, SD1 |
| 4 | SE1, SE2 | SC2 |
| 5 | SH1, SH2 | SE |
| any time | SG | the owner's yes on open question 4 |

`guard.ts` is edited by SA1, SB3, SC2 and SH1, so those four go in that order and are never built in parallel.

### Tests that matter most

- **SA1:**
  - an expired session gets 401 with "Session expired";
  - a revoked one gets plain 401;
  - the migration ends sessions older than 30 days and keeps newer ones;
  - a request carrying a dead `desk_session_<port>` before the live one passes.
- **SA2:**
  - a sign-out closes that browser's socket with 4401 and leaves another browser's socket open;
  - a socket whose session is revoked between the guard and `open` is closed with 4401;
  - a socket opened with 30 days left stays open past the first timer and closes at its expiry (fake clock).
- **SB1:**
  - a `curl` started by the test process (a descendant of the server) is refused as `desk-child`;
  - a `fetch` from the server's own process is refused as `desk-child` too: the client pid equals desk's pid, and the self-test relies on exactly this;
  - a connection held by two different programs is refused as `not-found`;
  - `lsof` is run by its absolute path.
- **SB3:** a valid link opened by a refused peer stays usable by the owner.
- **SC1 (pure, with a fake clock and a fake window):**
  - a second start cancels both, and both pages see `two-requests`;
  - the right code gives exactly one `signed-in`, and a second poll gets `gone`;
  - a wrong code ends the request;
  - the 4th start in a minute and the 13th in an hour from one program get `too-many`, while another program can still start;
  - a right code typed into a window whose request was already cancelled signs nothing in;
  - a start whose request was aborted during the peer check opens no window;
  - revoke-all ends a request that was answered but not yet collected;
  - a refused peer opens no window and uses up no tries;
  - the code uses only the 20 letters.
- **SC2:**
  - each sign-in route refuses a foreign Origin (403), a non-JSON body (415) and a foreign Host (421);
  - every other route still answers 401 without a session;
  - any request with Host `localhost:<port>` gets 421.
- **SD1:**
  - the AppleScript text is fixed;
  - the arguments carry the text;
  - the code is never in the arguments;
  - each exit maps to its answer, using a fake `osascript` whose path the test passes in (desk itself never looks on `PATH`).
- **SD2:** zenity's exit 1 with "cannot open display" maps to `no-window`, not `declined`.
- **SE:** each state renders its exact copy, Cancel posts `/cancel`, and a double click starts one request.

## Golden paths

Added to `docs/uat/golden-path.md` when SE merges. **Numbered from G180**, not G150 as first asked, because cloud.md already uses G150 to G154 and workspace-change.md uses G160 to G179.

| Id | Flow | Do | Expect |
|---|---|---|---|
| G180 | Sign in with the window | In a Chrome profile that has never seen desk, open `http://127.0.0.1:4141`. Click "Sign in to desk", and type the code into the desk window. | A window titled "desk (port 4141)" opens in front, naming Chrome. The page shows the same four letters. After Sign in, the page loads desk. Settings → Browsers lists "Chrome · this browser · signed in with the desk window". |
| G181 | Don't sign in | Click Sign in, then press "Don't sign in". | "Not signed in" with Try again. `/api/status` still answers 401. |
| G182 | A wrong code | Click Sign in, and type `ZZZZ`. | "That code didn't match". |
| G183 | Nobody answers | Click Sign in, and wait. | After 2 minutes the window closes by itself, and the page says "The window closed". |
| G184 | Two at once | In two signed-out browsers, click Sign in within a few seconds of each other. | The window closes. The first page says "Two browsers asked at once", and the second shows the same. Neither is signed in. |
| G185 | A website can't | From a page on another port (`python3 -m http.server 8000` serving a script that POSTs JSON to `/api/signin` with `credentials: "include"`), load it in a signed-out Chrome. | No window appears. The console shows the request blocked: a CORS preflight failure or 403. |
| G186 | Another user can't | As another macOS account (or `sudo -u nobody`), run `curl -X POST -H 'Origin: http://127.0.0.1:4141' -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:4141/api/signin`. Then open a fresh `desk link` URL the same way. | Both get 403. No window appears. The owner's browser can still use that link afterwards. |
| G187 | A command can't | In a thread, allow network and ask desk to run the `curl` from G186 as the owner. | macOS: the connection fails (curl exit 7). Linux: 403 `desk-child`. No window either way. |
| G188 | No screen | On a Linux box with no display, start desk, forward its port over SSH, and click Sign in. | Screen 5 names the box. `desk link` run on the box gives a link that signs the browser in. |
| G189 | Dev mode opens signed in | Start `bun run dev` from a background session. Then save a server file. | A browser tab opens on the dev desk, already signed in. The restart opens no second tab, and Settings → Browsers gains no second row. |
| G190 | Sign out | Settings → Browsers → Sign out on "this browser". | Screen 1 with "You signed out." A second signed-in browser stays signed in. |
| G191 | Sign out everywhere | With two browsers signed in, run `desk link --revoke-all`. | It prints "Signed out 2 browsers." Both pages switch to screen 1 within a second, with the revoked reason line. `desk link` still signs one in. |
| G192 | After 30 days | In the dev desk's `desk.db`, set this browser's `expires_at` to yesterday with `sqlite3`, and reload. | Screen 1 with "Your sign-in lasted 30 days and has ended." |
| G193 | A copied cookie isn't enough (SH) | Copy the `desk_session_4141` cookie value from DevTools, and call `/api/threads` with it from `curl`, with the right Host and Origin. | 401: no `X-Desk-Session`. |
| G208 | `localhost` isn't desk | Open `http://localhost:4141` in a signed-out browser. | The page offers only a link to `http://127.0.0.1:4141`. No sign-in button, and no cookie is ever set for `localhost`. |
| G209 | Revoked while a socket opens | Sign in two browsers. In one, run Sign out everywhere while the other is reloading. | Both land on screen 1, and neither keeps getting live updates. |

## As built

Written by XA after the packages merged, from the code. Where this differs from the text above, this is what runs.

- **What is built.** SA (sessions that end), SB·SD (the peer check and the window, macOS and Linux), SC1, SB3, SC2, SA4, SE, SF and SH, and SJ, which sends every browser call through `deskFetch` in `src/web/api.ts`. **SG is not built:** the sandbox still allows Apple Events; decision 4 tests SG first, then turns it on if `git`, `bun`, `rg` and `open` still work.
- **A session is two secrets (SH, tonight.md O9).**
  - **The cookie** is `desk_session_<port>`, `HttpOnly; SameSite=Strict; Path=/`, with a `Max-Age` of 30 days. A browser sends it to every port on 127.0.0.1, so on its own it signs nothing in.
  - **The page's token** is 32 random bytes in hex. Only its hash is stored (`sessions.page_hash`), beside the cookie's (`token_hash`), `created_at`, `expires_at`, `browser` and `method` (migrations `guard-002` to `guard-004`). `guard-004` deleted every older session, so each browser signed in once more when SH landed.
  - **How the page gets it.** `/setup` answers 302 to `/#s=<token>` and sets the cookie. `src/web/session.ts` takes the fragment off the address bar at once, asks `/api/status` with it, and keeps it in `localStorage` (`desk.session`) only if desk answers 200, because any page can send the browser to desk with a fragment of its own. A window sign-in returns it as `session` in the state poll's `signed-in` answer. `deskFetch` sends it as `X-Desk-Session` to paths on the page's own origin only.
  - **The live socket** carries it as the upgrade URL's `s` parameter, not in `hello` as tonight.md's O9 said: a browser can't put a header on a socket, and the guard takes the parameter from upgrades only. Another tab storing a new token under `desk.session` makes a signed-out tab reconnect.
  - **The guard** tries every `desk_session_<port>` value a request carries, finds the row by the page token's hash, and needs the cookie's hash to match that row.
- **Ending sessions (SA, tonight.md O10).** `GET /api/sessions` lists them (`id` is the first 16 hex characters of the cookie's hash). `POST /api/sign-out` ends this browser's and clears its cookie. `POST /api/sessions/revoke` takes `{id}` or `{all: true}`. `desk link --revoke-all` does the latter over `link.sock` and prints "Signed out N browsers. That was the desk on port P. Run `desk link` to sign one in again." Each live socket closes with 4401, the page asks `/api/status` and shows screen 1 with the reason. Sessions last 30 days from sign-in, and the expiry timer waits at most a day and re-arms.
- **Settings.** The section is "Browsers signed in" (`packages/settings/browsers.tsx`), not "Browsers". Each row reads "Chrome · this browser · signed in with the desk window, 3 Dec · ends 2 Jan", with Sign out, and "Sign out everywhere" asks before it acts.
- **The signed-out page** is `src/web/signed-out.tsx`, with the copy above. It remembers that this page had been signed in, so a 4401 shows the reason line; it posts `/api/signin/cancel` on `pagehide` with `keepalive`. `AtLocalhost` shows only the link to 127.0.0.1 and opens no socket.
- **Dev mode (SF).** `bun run dev` starts the child desk with `DESK_NO_OPEN=1`, and `src/dev.ts` opens one signed-in tab on the first start only, through `runOpen` and `openInBrowser` in `src/cli/open.ts`. The opener is imported only when the tab opens, so a bad edit to it costs that tab and never the launcher. `DESK_DEV_NO_OPEN=1` skips it. `openInBrowser` opens only on macOS (osascript, the link on stdin, never in arguments); on Linux `runOpen` prints the link.
- **Golden paths.** XA wrote them into `docs/uat/golden-path.md`. This spec's G194 and G195 are **G208 and G209** there, because hosted.md's VA owns G194 to G197.
- **Left stale elsewhere.** SECURITY.md still says "Sign-ins never expire, and there's no sign-out yet (#11)". It belongs to XB.

## Done means

- SA to SF and SH are merged with the owner's approval of each guard-rail commit, with tests and typecheck green. SG is merged or declined.
- G180 to G193, G208 and G209 pass in Chrome and Safari on this Mac, and G188 and the Linux half of G187 on a Linux box. The results are logged in `docs/uat/runs.md`.
- m1.md's package C notes, release-v0.1.md's V notes and SECURITY.md say how sign-in works now. tonight.md marks O9 and O10 done.
- `show-docs` has run, so the Desk docs artifact shows this spec.

## Open questions, with recommendations

1. **Type the code, or click Allow?** The owner's proposal was a code you compare, then Allow. **Recommend typing it.** The tests here showed plain Allow or Deny dialogs answered by something other than a deliberate click. Number matching exists for the same reason. It costs four keystrokes.
2. **A fixed 30 days, or 30 days from last use?** **Recommend fixed.** There's one date to reason about and no write on the request path, and signing in again is now one click and four letters. 30 days is longer than VS Code's or Syncthing's one week. That's acceptable with sign-out and `--revoke-all`.
3. **Run the peer check on `/setup` too?** **Recommend yes.** It makes a leaked link useless to other users wherever it leaked: `ps`, logs, the printed line or `setup-code`. It costs about 0.5 s once per sign-in on macOS.
4. **Close Apple Events to the sandbox (SG)?** **Recommend testing first, then yes,** if `git`, `bun`, `rg` and `open` still work inside the sandbox. It closes a path where a sandboxed `osascript` could drive other apps, depending on the permissions of the app that launched desk. It's a sandbox change, so the owner signs it.
5. **Build SH (O9's second token) now?** **Recommend yes, before cloud.md's C1.** Cookies ignore ports, so any server on another 127.0.0.1 port that the owner opens in the browser receives desk's cookie. That includes a dev server another user runs, or one a sandboxed Linux command with network on listens on. A box's tunnelled page receives the laptop's cookie too. M7's launcher, which reads the cookie, must then check the header as well.
6. **How does FN's phone sign in?** The peer check refuses connections that arrive through `tailscaled`. **Recommend:** FN's signed Host allow-list also lists the hosts for which `/setup` skips the peer check, using a code from `ssh <box> desk link`. The window flow stays off for those hosts.
7. **Keep printing the link at start-up?** It leaves a live code in the background session's log for 10 minutes. **Recommend keeping it.** With question 3's peer check the code is useless to others, and the CLI tests read it (`test/cli/run.ts`). Stopping it later is one line.
8. **On Linux, refuse desk's descendants, or close loopback to sandboxed commands?** **Recommend the ancestry rule now** (SB2). It is exact, because bwrap's pid namespace keeps every sandboxed process under desk. Giving network-on commands their own network namespace, for example with `pasta`, would also close loopback for every local service. That is worth its own sandbox spec, not this one.
9. **Rate limits.** **Recommend** 3 starts a minute and 12 an hour, counted after the peer check and per asking program, so neither other users nor a forwarder can use up the browser's tries. `desk link` is never limited.
10. **A code in the opener's arguments on a shared laptop (FD).** Another user there could read `xdg-open <url>` from `/proc`, or `open <url>` from `ps` on macOS, which doesn't hide other users' arguments (`/bin/ps` is setuid root; audit A1-4), and redeem the code through the tunnel, where the box sees only the owner's `sshd`. **Answered by VA:** the code is never an argument. `openInBrowser` hands it to `osascript` on stdin on macOS, and on Linux prints it for the owner to open by hand.
11. **Check the owner on every request, not just at sign-in?** It would make a cookie stolen by another user (by squatting desk's port while desk is stopped, see the top) useless, and would make SH matter less. `lsof` at 0.5 s can't run on every request; an in-process reader (`/proc/net/tcp` on Linux gives the uid in the same row; libproc on macOS) might take under a millisecond. Caching the answer per connection is not safe: a client can choose its source port and reuse one after the owner's connection closes. **Recommend:** after SB1 measures the in-process reader, add a uid-only check to every request if it costs under 1 ms; otherwise keep the disclosure.

## Sources

- **Research for this spec (2026-12-16):** tests on this Mac with `osascript` (focus, timeouts, button versus text field, inside desk's own Seatbelt profile) and with `lsof` peer lookup. The scratch scripts were `probe.ts` and `peer.ts` in the session's scratchpad.
- **RFC 8628:** §5.1, §5.4, §5.5 and §6.1.
- **Microsoft Entra:** number matching.
- **Jupyter Server:** security docs and `serverapp.py` (`use_redirect_file`).
- **VS Code `serve-web`:** `webClientServer.ts`.
- **code-server:** `routes/login.ts` (rate limits) and `logout.ts`.
- **Syncthing:** the config docs.
- **1Password:** KB 202408b.
- **Apple's AppleScript Language Guide:** `display dialog`.
- **Manual pages:** zenity(1) and notify-send(1).
- **KDE:** the kdialog docs.
- **freedesktop.org:** the notification spec.

## Review log

**2026-12-16, adversarial review** (as a website, another local process, another local user, a sandboxed command and a forwarder). The core design held: every path to a session needs both the id, which only the starting connection receives, and the owner typing that request's code into desk's own window. No attacker found a way to get both. What changed:

- **`localhost` dropped.** desk listens on 127.0.0.1 only, so another user could take `[::1]:4141`, which browsers try first for `localhost`, and harvest any cookie or `localStorage` token desk made for that name. desk now answers only as 127.0.0.1 (top, SC2, SE2, G208).
- **Rate limits per asking program,** not per desk. A forwarder could otherwise spend the browser's tries for an hour (top, step 4, question 9).
- **An aborted start opens no window.** If the connection closed during the peer check, its port may belong to someone else by the time `lsof` looks (step 3).
- **A late answer can't sign in a later request.** A window slow to close after a second start or a revoke is tied to its own request (Routes, SC1).
- **Peer check self-test at start-up.** Without it, a check that can't see sockets (desk inside another tool's sandbox, no `lsof`) would refuse every browser on both paths and blame "another user". Now it shows screen 5 and leaves `desk link` working as today (The peer check, screen 5).
- **Screen 6 by reason.** `desk-child` and `not-found` had copy that only fit `other-user`.
- **Absolute paths** for `lsof`, `osascript`, zenity and kdialog. desk runs them unsandboxed and trusts their answers, so one planted on `PATH` would be a forged answer and an escape.
- **Linux: a browser desk opened was desk's child,** so the ancestry rule would refuse it. desk now opens links detached (`setsid -f`).
- **Linux: dual-stack clients** appear in `/proc/net/tcp6`; the check reads both. A connection held by two different programs is refused.
- **zenity's exit 1 is also "can't open display",** which would have shown "Someone pressed Don't sign in". SD2 maps it to `no-window`. Under Wayland, zenity is kept off XWayland, where X11 clients can type into it.
- **Cookie tossing.** A page on another 127.0.0.1 port can plant a same-named cookie with a narrower Path, sent first. The guard now tries every value, so this can't lock the owner out.
- **Revocation gaps closed.** Revoke-all also ends a request answered but not yet collected. A socket upgraded just before a revoke is re-checked in `open`. The expiry timer can't wait 30 days (timers over about 24.8 days fire at once, which would loop); it now waits at most a day and re-arms.
- **Disclosed, not fixed:** another user squatting desk's port while desk is stopped can harvest the cookie and SH's token (question 11); revoking doesn't stop replies already running; "everywhere" means this desk only.
- **Fixed contradictions:** the table said the sandbox blocks Apple Events "(tested)", while the sandbox section and question 4 say untested; it now says untested, and adds posting keystrokes through Accessibility. SB1's test said desk's own `fetch` counts as the owner, against the rule that refuses desk's own pid. The packages still said `peer.ts` after the rename to `client-process.ts`. Question 10 was referenced but missing.
- **Checked and unchanged:** form posts (415 and 403), DNS rebinding (421), CORS reads, popups and click-jacked clicks (the session lands in the owner's own browser), framing (EG), lookalike windows (the code is useless without the id), synthetic input from a sandboxed command (it can't hold an id: macOS blocks loopback, Linux refuses desk's descendants), dialog fatigue (the owner only ever has a code from their own page, and only one window exists at a time), screen watchers, and headless runs (screen 5 and `desk link`).
