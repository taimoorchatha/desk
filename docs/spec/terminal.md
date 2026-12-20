# Terminal: a shell in a pane, for Claude Code, htv and anything else

Status: **built, 2026-12-20,** except what is listed here. TMA to TML and TMN are on main with the owner's approval; TMM (this package's bench at `test/terminal/flood.bench.ts`, G470 to G488 in `docs/uat/golden-path.md`, the audit rows T-1 to T-11, `SECURITY.md` and hosted.md) is the last. Not done yet: closing a terminal's tab doesn't end its shell (a fix is in progress, audit T-10); the font size isn't in Settings; the fake shell lacks `alt`, the OSC senders, colours and a box frame that G473, G476, G481 and G483 use; the owner's own try with Claude Code and htv (G486, G487) hasn't run; the flood bench has not run on a quiet Mac: on a loaded one it missed decision 10's loop and gap targets (details in `docs/uat/runs.md`; Linux passed). The spec below is as written on 2026-12-18; where the code differs, the code is right.

*Original status, 2026-12-18:* draft. Nothing here was built. The owner, the same day: "i would like to have a terminal pane as well. so i could run claude code in there." They also run their own full-screen TUI, htv ("htop for your AI coding sessions"), and want "a pretty good experience on the UI" for programs like it. desk doesn't install or integrate htv; it is one more program the owner runs. release-v0.1.md already expects this: "Later packages add other kinds through the `panel` slot, such as a diff view or a terminal."

It is built as packages TMA to TMN, **after v0.1 is green**, alongside child chats, ACP and import. **Four of them change guard rails and need the owner's signed approval first:** TMA (the dependency, and maybe the page's CSP), TMB (a process outside the sandbox, its line in the spawn audit, and a deny for tty devices in the seatbelt profile), TMF (serve.ts) and TMG (the switch in permissions.json). The rest touch no guard rail.

Facts come from Bun's own types and docs as installed (`node_modules/bun-types`, Bun 1.4.5), xterm.js's repository and npm, and Anthropic's Claude Code docs, all read on 2026-12-18. Each names its source; the list is at the end. htv is described from its README only.

**Read first:** `docs/principles.md` (3 and 6), `CLAUDE.md` (invariant 6), `docs/spec/ui-packages.md`, `docs/spec/release-v0.1.md` ("The layout is a tree"), `docs/spec/hosted.md`, `docs/security/audit.md` (A1-14, B-5, B-17), `src/http/guard.ts`, `src/http/live.ts`, `src/serve.ts`, `src/sandbox/index.ts` (`GUARD_RAILS`), `src/sandbox/small-env.ts`, `test/sandbox/audit.test.ts`, `src/web/keys.ts`, `src/web/packages/panes/`.

## What the owner gets

- **A terminal is a tab,** like a chat, in any pane: split it, drag it, minimize it. It runs your login shell in the folder of the chat you were in. Type `claude` or `htv` and they work as in your own terminal app.
- **Open one** from the command palette ("New terminal"), from "New terminal" under the New thread caret, or with Ctrl+Shift+`. It opens below the chat you're in.
- **Full-screen programs behave:** the right size on every split, drag, resize and restore; Ctrl, Alt and Option keys reach the program; desk's own shortcuts stay out of the way while the terminal has focus, and Cmd+Esc (Ctrl+Esc off a Mac) gives focus back to desk.
- **Reload the page and it's still there,** with its recent output and the program's screen. It ends when desk stops.
- **Only you type in it.** No model, tool, chat, child chat, skill or package API can read from it or write to it.
- **It's off until you switch it on** in Settings, Terminal, because it runs outside desk's sandbox. While it's on, Guard rails shows it loosened; while any terminal runs, the status bar says how many.

## The facts

### Bun's PTY (Bun 1.4.5) [B1]

- **`Bun.spawn(argv, {terminal: {cols, rows, name, data, exit, drain}})`** starts the child on a pseudo-terminal: "`stdin`, `stdout`, and `stderr` are all connected to the terminal", `proc.stdin/stdout/stderr` are `null`, and `proc.terminal` is the PTY. POSIX only (Linux, macOS); Windows uses ConPTY, which desk doesn't support anyway.
- **`name`** defaults to `"xterm-256color"` and only configures the PTY: "set the `TERM` env var separately with the `env` option".
- **`data(terminal, bytes)`** is called with each chunk the program writes. **`exit(terminal, code, signal)`** fires when the PTY stream closes; its code "is a PTY lifecycle status (0 = clean EOF, 1 = error), NOT the subprocess exit code". The program's own exit code comes from `proc.exited`.
- **`terminal.write(data)`:** "All bytes are accepted; any portion that cannot be flushed to the PTY immediately is buffered and delivered later. The `drain` callback fires once buffered data has been flushed." There is no limit on that buffer, so desk sets its own (decision 4).
- **`terminal.resize(cols, rows)`**, `setRawMode`, `ref`/`unref`, `close()`, and the termios flags.
- **No pause or resume.** Bun reads the PTY as fast as the program writes, so desk can't slow the program down; it can only choose what to send on (decision 4).
- **What the types don't say:** whether the child becomes a session leader with the PTY as its controlling terminal (job control, Ctrl+Z, and the hangup when the PTY closes depend on it). TMB's first test checks it with `ps -o sid,tty,tpgid`.

### Bun's WebSockets [B2]

- **One `websocket` handler per server.** Bun upgrades a request only when a handler calls `server.upgrade(req, {data})`, and every socket on the server shares the one handler. So a terminal's socket and the live socket share it, told apart by `ws.data` (decision 3).
- **`maxPayloadLength`** (default 16 MB) closes a socket that receives a bigger message with 1009. **`backpressureLimit`** (16 MB) and `closeOnBackpressureLimit` are per server too. `ws.getBufferedAmount()` gives one socket's queue; `ws.sendBinary(bytes)` sends binary.

### xterm.js [X1 to X6]

- **`@xterm/xterm` 6.0.0** (MIT, 2025-12-22, no dependencies) is the newest release on npm. Addons, each its own package, same date: `@xterm/addon-fit` 0.11.0, `addon-web-links` 0.12.0, `addon-unicode11` 0.9.0, `addon-webgl` 0.19.0, `addon-clipboard` 0.2.0 (depends on `js-base64`) [X1].
- **It draws cells, not HTML.** Output never becomes markup. `onData` gives what the owner types, "should be passed on to the backing pty"; `onBinary` gives mouse reports that aren't UTF-8. `write` is asynchronous; `resize` should be debounced [X2].
- **Hyperlinks (OSC 8)** go to the `linkHandler` option. `allowNonHttpProtocols` is false by default, and turning it on "without protection in `activate`" may cause XSS. Without a handler, a browser `confirm` is used [X2, X3].
- **`windowOptions`:** window manipulation and reports, "all features are disabled by default for security reasons" [X2].
- **Titles** (OSC 0 and 2) arrive through `onTitleChange`; the bell through `onBell`; any other OSC can be taken with `parser.registerOscHandler`, payloads capped at 10 MB [X2].
- **OSC 52 (clipboard)** is handled only by `@xterm/addon-clipboard`, and only with `allowClipboardAccess`; core has a hook for it [X3, X4].
- **The CSP problem.** xterm.js writes `<style>` elements (the scrollbar's colours, the DOM renderer's per-terminal theme classes), so under `style-src 'self'` without `'unsafe-inline'` parts of it are blocked. Issue #4445 is **open**: a 2023 fix was reverted, and PR #6417 (CSS variables set with `style.setProperty`) is open and reports that xterm.js then "works under style-src 'self' without 'unsafe-inline'". One report says 6.0.0 warns even with the WebGL renderer [X5]. desk's page has exactly that policy (A1-14), so TMA tests it first (decision 9).
- **Flow control:** xterm.js parses 5 to 35 MB/s and drops data past about 50 MB queued. Over a WebSocket the guide's answer is for the page to acknowledge what it has written, and for the server to stop sending while too much is unacknowledged, keeping that under 500 KB so Ctrl+C stays quick [X6].

### Claude Code in a terminal [L1]

- **New lines:** Ctrl+J, or `\` then Enter, "work in every terminal with no setup". Shift+Enter needs `/terminal-setup` in xterm.js-based terminals such as VS Code's, which writes that editor's config; it can't write desk's.
- **Option shortcuts** (Option+Enter for a new line, Option+P for the model) need "Use Option as Meta"; VS Code's is `terminal.integrated.macOptionIsMeta`.
- **Notifications:** a desktop notification only in Ghostty, Kitty and iTerm2; elsewhere nothing, or the bell with `preferredNotifChannel: "terminal_bell"`.
- **`/terminal-setup` in VS Code turns GPU acceleration off "to prevent garbled text"** in its xterm.js terminal. This weighs against the WebGL addon (addon question 4).
- **Status:** terminals that implement OSC 7501 can show whether a session is working or waiting. Later.

### htv [H1]

A Python full-screen TUI: a box-drawn table of sessions, arrow and letter keys, `/` search. Enter `exec`s the harness in the same terminal; `t` jumps to a tmux pane or starts a detached tmux session; `v` views a conversation. It scans with `ps` and `lsof`. So it needs: correct sizes, box-drawing that joins up, arrow keys in whatever mode the program asks for, and a shell outside the sandbox (inside it, `ps` and `lsof` of other programs fail).

## Decisions

### 1. Outside the sandbox, as your own terminal app is

The terminal runs the owner's login shell **as the owner, outside desk's sandbox**, with the owner's files, Keychain and network. It is the owner's own terminal in a browser tab, not a tool desk runs.

**Why not inside the sandbox:** what the owner wants to run there needs what the sandbox takes away. Claude Code needs its login (the Keychain on macOS, `~/.claude`), the network, and write access to wherever the owner works; htv needs `ps` and `lsof` of other processes and tmux's socket. A sandboxed terminal would be a worse `run_command`.

**What that means, said plainly in Settings:** anything run in the terminal can do whatever the owner can, including editing `~/.desk/permissions.json` and desk's own source. Claude Code running there is fenced by Claude Code's own permission prompts, not desk's. This is no different from Claude Code in Terminal.app, and it is the owner's choice each time they type a command.

**The shell:** `terminal.shell` in `permissions.json` if set; else `SHELL` from desk's environment; else the login shell from the user database (`os.userInfo().shell`); else `/bin/zsh` on macOS and `/bin/bash` on Linux. It must be an absolute path to an executable file listed in `/etc/shells`. It runs as `[shell, "-l"]` (zsh, bash and fish all take `-l`), so the owner's profile sets up `PATH` and the rest.

**The folder:** the page sends one; by default the focused chat's current folder, else desk's default workspace. The server accepts any absolute path that is an existing directory, after `realpath`. No `workspaceProblem` refusal: the owner may open a shell in `~` or `/`, as anywhere else.

### 2. The environment: an allow-list, then the login shell

desk's own environment isn't the owner's. As a service it is nearly empty; under `bun run dev` it is an allow-list; started from a shell it holds that shell's environment **plus whatever Bun loaded from a `.env`**, which can include a model key and `DESK_*` settings (B-5). So the terminal never inherits it wholesale:

- **Copied when present:** `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `LANG`, every `LC_*`, `TZ`, `TMPDIR`, `SSH_AUTH_SOCK` (git over SSH); on Linux also `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` (secret stores and credential helpers).
- **Set:** `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=desk`, `TERM_PROGRAM_VERSION=<desk's version>`.
- **Never copied:** everything else, so every `DESK_*` variable (`DESK_HOME`, `DESK_PORT`, `DESK_UNSANDBOXED`, `DESK_LLM` ...), model keys Bun loaded from a `.env`, `NODE_OPTIONS`, `BUN_OPTIONS`, and `CLAUDECODE` and `CLAUDE_CODE_*` when desk itself was started from inside Claude Code (a nested `claude` would otherwise think it is a subprocess).
- **desk's session token is never in any environment:** it exists only in the browser and, hashed, in `desk.db`. There is nothing to strip.
- **The login shell then builds the owner's usual environment** from their own dotfiles, so a key the owner exports in `~/.zshrc` is there, as in Terminal.app. That is theirs, not desk's.

It lives in `src/terminal/env.ts`, one list and one function, beside `smallEnv` and `allowedEnv` but separate from both: those are for programs desk runs, this is for the owner's shell.

### 3. Transport: one guarded WebSocket per terminal, beside the live socket

**Not multiplexed on `/api/live`.** The live socket carries the event log in order, and closes and replays when it falls behind ("Fell behind", 1013). Terminal output is bulky and bursty: on the same TCP stream a Claude Code redraw would queue in front of a chat's next event, and a flood would close the live socket and make every chat replay. Separate sockets keep chats unaffected (invariant 5's spirit) and let each socket have its own flow control.

**The route:** `GET /api/terminals/:id/socket`, upgraded by `src/http/terminals.ts` exactly as `live.upgrade` does: `guard.check` first (Host, Origin, the cookie and the page token in `?s=`), then the terminal switch, then the id. Refusals go through `withSecurityHeaders`. It skips nothing in the guard and adds no exception to invariant 6's list. `open` looks the session up once more, as the live socket does, and the socket closes when its session ends or expires (the live socket's expiry watch, moved to `src/http/sockets.ts` and shared).

**One handler, two kinds.** `ws.data` gains `kind: "live" | "terminal"`, and `src/http/sockets.ts` (about 30 lines) hands each callback to `live.websocket` or `terminals.websocket` by kind. serve.ts passes it as its `websocket`. The same file sets `maxPayloadLength: 128 KB` for the server: the live socket's largest frame from the page is the `open` frame, about 36 KB at its cap.

**Frames:**

| Direction | Binary | Text (JSON, checked with zod) |
|---|---|---|
| page → desk | bytes to write to the PTY, at most 64 KB a frame | `{type: "resize", cols, rows}` (cols 2 to 1000, rows 1 to 500); `{type: "ack", bytes}` |
| desk → page | the program's output, coalesced, at most 64 KB a frame | `{type: "ready", cols, rows, title, state}`; `{type: "exited", code, signal}`; `{type: "taken"}` (opened in another tab); `{type: "skipped", bytes}`; `{type: "dropped", bytes}` (input past the 8 MB cap) |

A text frame that doesn't parse, or a binary frame over 64 KB, closes the socket (1008 or 1009). The page splits a paste into 64 KB frames.

**Other routes,** all behind `guard.check`, in `src/http/terminals.ts`:
- `POST /api/terminals` `{folder?, cols, rows}` → `{id, folder, shell}`. 403 "The terminal is off. Turn it on in Settings, Terminal." 429 "6 terminals are running, the most at once. Close one, or raise terminal.maxRunning in Settings, Guard rails."
- `GET /api/terminals` → `[{id, folder, title, state: "running" | "exited", exitCode?, startedAt}]`, for the status item and for tabs after a reload. `title` is the program's text, shown only as text.
- `DELETE /api/terminals/:id` (with a JSON content type, as the guard requires of every non-GET) ends it.

**Ids** are 32 random hex characters. The guard is the gate; an unguessable id means one session can't stumble into another's by counting.

**As built (TME, 2026-12-19):** `src/http/terminals.ts` returns `{routes, websocket}`; TMF spreads and dispatches them. A text frame over 1 KB closes with 1009; a socket whose terminal has ended closes with 4404, and a signed-out one with 4401. While any terminal is open the switch is read once a second, so Settings, a restored version and a hand edit all end every terminal within a second; a `permissions.json` that doesn't parse reads as off, as `src/permissions/terminal.ts` reads it, and ends them too: every route and the upgrade refuse while it can't be read, so a terminal kept running could be neither listed, closed nor reattached, and the status bar couldn't count it (TME review, 2026-12-19: option (a), the spec's single off state, over keeping programs alive through a typo). `DESK_TERMINAL_FAKE` is read here. The expiry watch is TMF's.

### 4. Sessions on the server: a bounded ring, survives a reload, ends with desk

`src/terminal/sessions.ts` keeps each running terminal: its process, its PTY, its size, a ring of recent output, a few tracked modes, its title, and at most one attached socket.

**The ring** (`src/terminal/screen.ts`, pure) is a fixed buffer of the last `terminal.scrollbackKB` of output (default 1024). Each byte has an offset; each socket remembers the offset it has been sent up to. Output costs one copy into the ring and one linear scan, nothing that grows with time.

**The scan** watches the output for the few things a reattached page must know, all cheap to find byte by byte (a sequence split across two chunks is carried over):
- the alternate screen (`?1049`, `?1047`, `?47`), and where in the ring each stretch of it began and ended;
- cursor keys mode (`?1`), bracketed paste (`?2004`), mouse reporting (`?1000`, `?1002`, `?1003`, `?1006`), focus reporting (`?1004`) and cursor visibility (`?25`);
- the last title (OSC 0 or 2), cut to 100 characters.

**Attaching** (a page opens the socket): the server sends `ready`, then a resync:
1. a reset (`ESC c`);
2. the ring from its first line break, **leaving out every stretch that was in the alternate screen** (that screen is gone once a program leaves it, and replaying it would draw it over the shell's history);
3. the current modes, set explicitly;
4. if the program is in the alternate screen now: the switch to it, then a nudge: the PTY is resized one row smaller and back, 50 ms apart, so the program gets two SIGWINCH and redraws its whole screen. Full-screen programs (curses, Ink) redraw on SIGWINCH. A shell at its prompt is never nudged.

Then live output follows from the ring's end.

**Flow control,** after the xterm.js guide [X6], with the server as the buffer since Bun can't pause a PTY:
- The page acknowledges every 64 KB it has written into xterm.js (`write`'s callback), with `{type: "ack", bytes}`.
- The server sends while less than 256 KB is unacknowledged and the socket's queue is under 1 MB; otherwise it stops and leaves the bytes in the ring.
- When the page catches up, the server sends on from the socket's offset. If the ring has moved past that offset, it sends `skipped` and a resync instead. So a flood never queues more than 256 KB in the page, Ctrl+C is felt at once, and a flood costs the server at most the ring.
- Output is coalesced: chunks from `data` are gathered for at most 8 ms or 64 KB, then sent as one binary frame.

**Input:** each binary frame is written to the PTY as it is. Bun buffers what the program hasn't read; desk counts bytes written since the last `drain` and, past 8 MB, drops input and tells the page "Input dropped: the program isn't reading it." TMB's first tests settle whether `drain` fires after every buffered write, which this needs.

**One page at a time.** A second attach (another tab, another device) takes the terminal: the first socket gets `taken` and closes, and its tab shows "Open in another tab. [Take it back]". The size belongs to whoever is attached.

**A reload** closes the socket; the terminal keeps running; the page reattaches and resyncs. **A tab that isn't shown, or a minimized pane,** unmounts its view and detaches, so a terminal nobody looks at costs the page nothing. It reattaches when shown.

**When it ends:**
- **The shell exits:** `exited` with its code. The tab keeps the last screen, dimmed, under one line: "Exited (code 0) · Restart · Close". Restart starts a new shell in the same folder, in the same tab.
- **The owner closes it** (`DELETE`): the PTY is closed, which hangs up the shell's session (SIGHUP), as closing a window in any terminal app does. If the shell itself is still alive 3 s later, desk kills the shell (not its group).
- **desk stops** (quit, crash, `bun run dev` restarting after a server edit): the PTYs close with desk's process, so every shell gets the hangup. Programs that ignore it (tmux, `nohup`) keep running, as they would after closing any terminal. After a restart the tabs show "Ended when desk stopped · Restart". To keep Claude Code across a desk restart, run it in tmux (htv's `t` starts one). A terminal host that outlives desk is open question 5.
- **Switched off** in Settings: every terminal ends, after the switch asks "End 2 running terminals?"
- **"Sign out everywhere":** every terminal ends, through `guard.onSessionsEnded`'s `everywhere` flag. A single sign-out only closes that session's sockets; its terminals keep running for the owner's other sessions.

**Limits,** in `permissions.json`'s `terminal` section, raised only by the owner: `maxRunning` 6 (each is a shell, about 1 MB of ring here and up to 5000 lines in the page); `scrollbackKB` 1024 (at most 8192).

**What is never stored:** a terminal's bytes never touch disk, the event log, search, the bus, or any model request. The layout in localStorage holds only `{kind: "terminal", id, folder}`.

### 5. Who can type: only the owner's page

By structure, not by rule:
- **The only way in is the terminal's socket,** and the only way to open it is the owner's session (cookie plus page token). No route reads a terminal's output except that socket.
- **No tool, route, bus frame, peer message or `@desk/ui` hook touches a terminal.** `src/terminal/` is imported only by `src/http/terminals.ts`, and a test (TMD) fails if anything else imports it, as the spawn audit does for processes. `list_chats` doesn't list terminals; a child chat can't start or read one.
- **Untrusted (iframe) packages can never reach it:** they run without `allow-same-origin`, so they can't read the page token, and their requests carry `Origin: null`, which the guard refuses on every upgrade.
- **Trusted in-page packages run as the page,** so they could type into a terminal; that is what "trusted" means (ui-packages.md), and the security section says so.
- **Later, "Send selection to chat"** may put a terminal's selected text into a chat's composer. Only the owner's click does it, the text stays in the composer for the owner to send or not, and it is listed under Later, not built here.

### 6. The tab kind and the pane layout

`src/web/packages/panes/layout.ts`: `Item` becomes `{kind: "chat"; thread} | {kind: "terminal"; id; folder}`. The functions that find a tab by `tab.thread` find it by a key (`thread`, or `terminal:<id>`). `saved.ts` accepts both kinds. `shell.tsx` renders the active tab with `<Slot name="panel" keyedBy={item.kind} ...>`, so the terminal package's `panel` contribution of kind `"terminal"` draws it, as the chat view draws chats. Only chat items count toward the live socket's `open` frame. `folder` is in the item so Restart works after desk has forgotten the terminal.

**Opening:**
- The palette's **"New terminal"**; **Ctrl+Shift+`** (VS Code's key, free on macOS, where Cmd+` cycles windows); and **"New terminal"** in the New thread caret's panel, through a new slot the threads package defines, `threads.new`, so the terminal package adds an entry without reaching into the panel's code.
- It opens **below the focused pane** (a column split, 65/35), or as a tab when a terminal pane is focused. While the switch is off, the palette entry says "The terminal is off. Turn it on in Settings, Terminal." and the other two aren't shown.

**The tab:** `>_` and the title: the program's title if it set one, else the folder's last part (`desk`). Close on hover, as chat tabs have; closing a running terminal asks once, inline in the tab, "End? · Yes · No".

**As built (TERM-CLOSE, 2026-12-20):** closing a terminal tab (its x, a middle-click, the tab menu's Close, Mod+W) ends the shell with `DELETE`, of the tab's newest id after any Restart. The panes package defines the slot `panes.tab-close`, keyed by tab kind; the terminal package contributes a closer (`isRunning`, `end`), so panes import no terminal code. A shell asks first ("End? Yes, No", the caret on No, Esc keeps it) unless desk's list (read every 5 s and on focus) says it has exited, so a shell the list doesn't show yet, such as one a Restart just made, is asked about; an exited one closes at once and is ended to free its output. Only the browser tab where the owner closed it ends the shell: the end runs in the close action, never from a change in the shared saved layout.

**Minimize** (the pane-minimizing package being built): a minimized pane's terminal detaches and keeps its size; restoring reattaches and resizes only if the grid changed.

### 7. Keys, focus, copy and paste

**While a terminal has focus:**
- **Ctrl, Alt and Option keys go to the program.** desk's core key listener (`src/web/keys.ts`) skips every keybinding when the key's target is inside an element marked `data-desk-terminal`, except bindings marked `inTerminals: true`. xterm.js's input is a `<textarea>`, so without this the pane keys that work in text fields (Ctrl+1..9, Ctrl+\\, Alt+[, Alt+], Alt+W, Ctrl+Tab) would take keys that mean something in a shell (Ctrl+\\ is SIGQUIT; Alt+[ starts an escape sequence).
- **Cmd keys stay desk's and the browser's on a Mac** (Cmd+C, Cmd+V, Cmd+K, Cmd+W, Cmd+1..9): terminals don't send Cmd to programs.
- **Off a Mac,** the browser keeps Ctrl+W, Ctrl+T and Ctrl+N whatever a page does; Ctrl+W, a shell's delete-word, would close the browser tab. So while any terminal runs, the page sets `beforeunload` and the browser asks before closing.
- **The escape key: Cmd+Esc on a Mac, Ctrl+Esc elsewhere** (`Mod+Escape`, `inTerminals: true`) moves focus to the pane's other content or the sidebar. Plain Esc is the program's (it interrupts Claude Code). A click anywhere outside also moves focus. The first time a terminal takes focus in a browser, a hint shows for 3 s: "Cmd+Esc to leave the terminal". It is a keybinding like any other, so the owner can change it.
- **Option as Meta** is on by default on a Mac (`macOptionIsMeta`), so Claude Code's Option+Enter and Option+P work; a switch in Settings, Terminal turns it off for typing accented characters.

**Right-click** on a terminal's screen stays the terminal's: desk's own menu (`docs/spec/context-menu.md`) stops at `data-desk-terminal`, so the browser's menu, or whatever xterm.js and this package add, shows there. A terminal's **tab** gets desk's tab menu: New chat › (Right, Left, Above, Below, As a tab) in the terminal's folder, Split, Minimize pane and Close tab, which asks first when the shell is running, as the tab's × does. It has no Rename… or Under this chat.

**Copy:** selecting copies nothing by itself. Cmd+C (Mac), Ctrl+Shift+C (elsewhere) or the context menu copies the selection. **Paste:** Cmd+V, Ctrl+Shift+V or the context menu; xterm.js wraps it in bracketed-paste markers when the program asked for them.
- **A paste with a line break** asks first, in every mode: "Paste 3 lines? Each runs as it arrives." A shell at its prompt runs pasted lines one by one; this stops a copied web snippet with a hidden line from running unseen. Bracketed paste doesn't skip the question: any output can turn the mode on (`ESC[?2004h`, from `cat` of a file), and a program that doesn't read the markers, such as `sh` or `read`, still runs each line (audit 2, UI-2).
- **A paste with a control character other than tab, CR and LF** asks first in every mode: "This paste has control characters, such as Esc, that a program can act on as keys. Paste it?" xterm.js passes a paste through untouched, so a forged `ESC[201~` inside it ends the bracketed block early and the lines after it run, and a key such as Ctrl+O (zsh's accept-line) runs a line with no line break.
- **A paste over 4 MB is refused:** "That's 5.2 MB; paste it into a file instead." (Claude Code's docs say the same of large pastes [L1].)

**Focus and panes:** clicking a terminal focuses its pane, as clicking a chat does; the focused pane's terminal takes the caret, as the focused composer does.

### 8. What the program's output may do

xterm.js draws text into cells; nothing in the output is ever HTML. The rest, sequence by sequence:

| Sequence | Decision | How |
|---|---|---|
| Titles (OSC 0, 1, 2) | **allow**, as plain text | Control, bidi and zero-width characters shown as `[U+202E]` (`Shown` in `src/web/hidden.tsx`, from B-6), cut to 100 characters. Shown only in the tab and the status list. |
| Window reports and moves (`CSI t`, title report) | **drop** | `windowOptions` stays all off (xterm.js's default). A title report would echo program-chosen text into the shell's input. |
| Hyperlinks (OSC 8) | **allow http(s) only, on the owner's click** | `linkHandler` with `allowNonHttpProtocols: false`. Hovering shows the real address; Cmd+click (Ctrl+click elsewhere) opens it with `noopener,noreferrer`. A plain click is the program's (mouse reporting). `file:`, `javascript:` and every other scheme are not links. |
| Plain URLs in text | **allow http(s) only, on the owner's click** | Only with the web-links addon (addon question 2), the same handler. |
| Clipboard write (OSC 52) | **ask** | desk's own `registerOscHandler(52)`, no clipboard addon. A bar on the terminal: "The program wants to copy 120 characters. [Copy] [Ignore]". The click is the user gesture the clipboard API needs. Over 1 MB: dropped. |
| Clipboard read (OSC 52 `?`) | **drop** | Never answered. |
| Notifications (OSC 9, OSC 777) | **drop** | Later: a desk notice, after the owner opts in. |
| Bell (BEL) | **allow, silently** | A dot on the tab when it isn't shown; a brief flash of the tab when it is. No sound. |
| Working directory (OSC 7) | **allow** | Read for the tab title and for "New terminal here"; the path is shown as text. |
| Colours (OSC 4, 10, 11, 12) | **allow** | Set and query are xterm.js's own; queries answer with desk's theme colours. |
| Images (sixel, iTerm2's OSC 1337) | **drop** | No image addon is loaded; xterm.js ignores them. |
| Program status (OSC 7501), shell marks (OSC 133) | **drop** | Later: a "working / waiting" mark on the tab for Claude Code [L1]. |

### 9. Rendering and the page's CSP

- **The DOM renderer** first, xterm.js's default; no WebGL (addon question 4).
- **Lazy:** the terminal package loads xterm.js with a dynamic `import()` when the first terminal opens. TMI checks that Bun's HTML bundling splits it; if not, it adds xterm.js's minified size to every page load, which TMI measures and reports.
- **The CSP.** desk's page forbids inline styles (`style-src 'self'`, A1-14), and xterm.js 6.0.0 writes `<style>` elements [X5]. TMA tests xterm.js 6.0.0 in Chrome, Firefox and Safari under desk's exact policy before anything else is built:
  - **If PR #6417 (or another fix) has shipped,** desk pins that version and the policy doesn't change.
  - **If not, and only `<style>` elements are refused,** the narrowest loosening is `style-src-elem 'self' 'unsafe-inline'`, page-wide, with `style-src-attr` still refused. It lets injected HTML add a stylesheet, but desk never renders model or tool output as HTML (invariant 6), and with `img-src`, `font-src` and `connect-src` limited to desk's own address a stylesheet has nowhere to send what it reads. It is a guard-rail change (the page's policy is "fixed-headers" in `src/permissions/guard-rails.ts`): open question 1.
- **Theme:** an xterm.js theme built from desk's tokens (`--bg`, `--text`, the accent, the selection) and a 16-colour ANSI palette for each of desk's light and dark backgrounds, chosen for contrast on `#fbfaf8` and `#161514`. It follows desk's theme the moment it changes (`term.options.theme`). `minimumContrastRatio: 1` (no lift): xterm.js's DOM renderer lifts a colour with a style attribute, which desk's page refuses (TMA's run), and a refused lift also loses the cell's own colour. Lifting low-contrast program colours needs style attributes allowed or another renderer.
- **Font:** desk's `--mono` stack, 13 px, `lineHeight: 1`, so box-drawing characters (htv's frame) join up. Font size is in Settings, Terminal. Block cursor, blinking only while focused. 5000 lines of scrollback in the page.
- **Size:** a `ResizeObserver` on the terminal's box, debounced 50 ms; a new grid sends `resize`, which the server applies with `terminal.resize` (the program gets SIGWINCH). A box under 2 columns or 1 row (mid-drag, minimized) sends nothing. With the fit addon (addon question 1) the grid is xterm.js's own measure; without it, desk measures one character of the font itself.
- **Narrow screens** (under 640 px wide): the terminal fills its tab as a chat does, at 12 px. On a touch screen, TMN adds a row under it: Esc, Tab, Ctrl (sticky), arrows and "Done" (the escape key), since a phone keyboard has none of them.

### 10. Keeping chats smooth (invariant 5)

- **A separate socket per terminal,** so a flood never sits in front of a chat's events (decision 3).
- **The server does a fixed, small amount per byte:** one copy into the ring and one scan, then frames of up to 64 KB every 8 ms. Nothing grows with the terminal's age; nothing touches SQLite.
- **The page parses only what is shown.** Hidden and minimized terminals are detached; a visible one never has more than 256 KB waiting in xterm.js.
- **Measured, not assumed:** TMM's bench floods a fake shell at full speed (200 MB) while a fake-model chat streams, and records desk's event-loop delay (the pool's loop monitor) and the gap between a chat's `live.text` frames. Targets: loop delay p99 under 20 ms, frame gaps p95 under 50 ms, and Ctrl+C stops the flood on screen within 300 ms. A miss is reported, not hidden; the fix would be moving the PTYs into a Bun worker.

### 11. The switch: off until the owner turns it on

- **Where:** `permissions.json`, a new `terminal` section: `{on: false, inDevMode: false, shell?, maxRunning: 6, scrollbackKB: 1024}`. permissions.json is protected (readable, never writable by commands or file tools), and every write through Settings keeps the old file as a version, so turning it on can be undone like any guard rail. Font size and Option as Meta are not guard rails and live in `settings.json`'s `terminal` section.
- **Settings, Terminal,** beside the switch: "Runs your login shell outside desk's sandbox, as you, with your files, keys and network. Only your signed-in browser can type in it; no model, tool or chat can. Whatever you run there, Claude Code included, can do anything you can." It writes through the guard-rails route, as YOLO's switches do.
- **Settings, Guard rails** gets a row, "Terminal: a shell outside the sandbox", **loosened** while on, so the existing loosened badge shows. A status item, `>_ 2`, shows while any terminal runs and lists them on click. The terminal package joins `SHOWS_GUARD_RAILS`, so `disabledPackages` can't hide them.
- **Dev mode needs a second switch,** `terminal.inDevMode`. In dev mode a chat's edit under `src/web/` becomes the page's code on hot reload (B-17), and the page's code can type into a terminal, so a model's edit would be one reload from an unsandboxed shell. The same reasoning as YOLO's `inDevCheckout`.
- **Never in a desk hosted for others.** hosted.md recommends against hosting desk for other people, and nothing builds it. If such a desk is ever built, the terminal package isn't in its build and the switch is refused; the hosted spec must say so. A desk reached from the owner's own devices (hosted.md's Tailscale Serve) is still the owner's, and the switch works there; Settings, "Browsers signed in" lists every browser that could type.
- **Fakes:** under `DESK_LLM=fake` nothing changes; the terminal is a real shell. `DESK_TERMINAL_FAKE=<script>` replaces the shell with `bun <script>` only with `DESK_DEV=1`, for golden paths.

## The desk invariants, checked

1. **The log is the truth.** Terminals write no events. They are processes that end with desk, like a page's layout or a running command's live output, and no projection reads them. desk prints one line on its own output when a terminal starts and ends (`desk: terminal 3f2a… started in ~/desk`), never the bytes (open question 10).
2. **Append-only.** Untouched.
3. **The request builder is pure.** Untouched. No terminal text ever reaches a request.
4. **One owner of reply state.** Untouched. Terminals aren't replies; reply.ts isn't edited.
5. **Nothing whose cost grows with history on the request path.** A terminal's cost is bounded by its ring and its own socket (decision 10).
6. **Security.** The new routes and the socket pass the whole guard; no new exception. Output is drawn as cells; titles and paths are text nodes.

## Security: what a terminal adds

**The new power:** with the switch on, anything that can act as the owner's page can run any command as the owner, outside the sandbox. Before, the same thing could already approve a permission card, so the class of risk isn't new; the cost of it is higher and the path shorter.

| Threat | Mitigation |
|---|---|
| Script injected into the page (XSS) | `script-src 'self'`, no inline script; output never rendered as HTML (xterm.js cells, titles as text); the switch off by default. A CSP loosening for styles (decision 9) allows no script. |
| A trusted in-page package | Runs as the page, so it can type. Only packages the owner reviewed are trusted (ui-packages.md). M8's trust prompt should say "can type in your terminals" for any in-page package while the switch is on (a change this spec asks of M8). |
| An untrusted (iframe) package | Can't read the page token; its requests carry `Origin: null` and are refused at the upgrade. |
| Page code a chat wrote (dev mode, B-17) | Terminals stay off in dev mode unless `inDevMode` is also on. |
| A stolen session | Needs both the cookie and the page token (A1-1, SH). Sessions end after 30 days; "Sign out everywhere" ends every terminal; the status item and Guard rails show terminals running. |
| Another site, DNS rebinding | Host and Origin checked on the upgrade (421, 403), as on the live socket. |
| A sandboxed command calling desk's port (Linux L-4) | Has no session: 401. |
| Output that acts: answerback, clipboard, links, titles | Window reports off; OSC 52 asks and never reads; links http(s) only, shown before opened, on Cmd/Ctrl+click; titles stripped of hidden characters (decision 8). |
| Pastejacking | A multi-line paste asks, and so does any paste with a control character such as Esc, in every mode, since output can turn bracketed paste on and a forged `ESC[201~` ends the bracketed block early (decision 7). |
| desk's secrets reaching the shell | Environment allow-list (decision 2); the session token is in no environment. |
| A flood exhausting memory | Ring cap, 256 KB unacknowledged per page, 64 KB frames, 128 KB server message cap, 8 MB input cap, `maxRunning`. |
| The terminal outliving its owner's attention | The status item while any runs; all end with desk, when switched off, and at "Sign out everywhere". |
| A program in the terminal editing desk's guard rails | Accepted, stated in Settings: it is the owner's shell. The owner's own Claude Code is fenced by its own prompts. |

**Rows for `docs/security/audit.md`** (added by TMM, under a new "Terminal (docs/spec/terminal.md)" heading):

| ID | Gap | Status |
|---|---|---|
| T-1 | With the terminal on, any script running as the page (XSS, a trusted package, page code a chat wrote) can run commands outside the sandbox. | accepted when on (owner's switch, off by default); dev mode needs `inDevMode` too; B-17 tracks protecting the page's code |
| T-2 | The page's CSP may need `style-src-elem 'unsafe-inline'` for xterm.js (#4445). | open until TMA; owner's call (open question 1) |
| T-3 | Output-driven actions: OSC 52, OSC 8, titles, window reports. | planned (TMK): decision 8's table |
| T-4 | A multi-line paste into a shell runs each line; a forged `ESC[201~` or a control key in a paste does the same with bracketed paste on. | planned (TMJ): asks first |
| T-5 | desk's own environment (`.env` keys, `DESK_*`) reaching the shell. | planned (TMB): allow-list |
| T-6 | Unbounded memory from a flooding program or a huge paste. | planned (TMD, TME): ring, acks, frame and input caps |
| T-7 | Programs run in the terminal can edit desk's guard-rail files and source. | accepted: the owner's own shell, said in Settings |
| T-8 | Terminals survive a single sign-out (only "everywhere" ends them). | accepted, open question 8 |
| T-9 | On macOS a sandboxed command can read a terminal's tty device and take the owner's keystrokes. | fixed 2026-12-19: the seatbelt deny landed (item 7 below) |

## Golden paths (G470 to G488)

*As run, with the fake's commands that exist and the known gaps, these are in `docs/uat/golden-path.md`; that copy is the one to follow.*

G440 to G466 are child-chats.md's; nothing uses G467 and up. Run each on a fresh `DESK_HOME`, with `DESK_NO_OPEN=1`, on a port other than 4141, never with `~/.desk` or `~/.desk-dev`. G470 to G485 use the fake shell (`DESK_DEV=1`, `DESK_TERMINAL_FAKE=test/terminal/fake-shell.ts`). G486 to G488 are the owner's, with their real shell.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G470 | Off by default | Fresh desk. Open the palette, type "terminal". Open the New thread caret. `POST /api/terminals` with the page's session. | The palette entry says "The terminal is off. Turn it on in Settings, Terminal."; the caret has no "New terminal"; the route answers 403 with those words. No status item. |
| G471 | Switching on | Settings, Terminal: read the line, switch on. Open Guard rails. Switch off with a terminal running. | Guard rails shows "Terminal: a shell outside the sandbox" loosened, and the badge shows. permissions.json has a new saved version. Switching off asks "End 1 running terminal?"; after Yes the tab shows "Ended". |
| G472 | Open in the chat's folder | In a chat whose folder is `~/proj`, press Ctrl+Shift+`. Start desk with `ANTHROPIC_API_KEY=x` and `DESK_FOO=y` in its environment first. | A pane opens below, titled `proj`. The fake prints its cwd `~/proj`, `TERM=xterm-256color`, `TERM_PROGRAM=desk`, no `DESK_*`, no `ANTHROPIC_API_KEY`, and its tty is the PTY and it leads its own session. desk's output has one "terminal … started" line. |
| G473 | Sizes | Run the fake's `alt` (it prints cols×rows on each SIGWINCH). Drag the split; resize the window; minimize and restore the pane; move the tab to another pane. | Every printed size matches the grid on screen. Minimize and restore with no change prints nothing. |
| G474 | Keys | Focus the terminal. Press Ctrl+C, Ctrl+\\, Ctrl+1, Alt+[, Alt+W, Ctrl+Tab, Esc, Tab, Option+Enter, arrow keys in normal and in cursor-keys mode. Then Cmd+K, then Cmd+Esc. | The fake echoes each key's bytes, in the right mode for the arrows; no pane switches, closes or tab changes happen. Cmd+K opens the palette. Cmd+Esc moves focus out of the terminal, and the hint showed the first time. |
| G475 | Copy and paste | Select text, Cmd+C. Paste one line. Paste three lines with bracketed paste off, then on. Paste 5 MB. | The clipboard holds the selection. One line arrives. Three lines ask first, off and on, and when on arrive wrapped in `ESC[200~ … ESC[201~` once allowed. A paste of `echo hi`, `ESC[201~`, a line break and `touch x` asks first even when on. 5 MB is refused with the words. |
| G476 | Reload and another tab | Run `flood 10M`, then `alt` with mouse and cursor-keys modes on. Reload the page. Open desk in a second browser tab and open the terminal there. | After the reload the fake's screen is back (it redrew on the nudge), no history is doubled, and arrows still send cursor-keys sequences. The second tab takes it; the first shows "Open in another tab. [Take it back]". |
| G477 | Chats stay smooth | A fake-model chat streams a long reply. The fake floods 200 MB. Press Ctrl+C. | The chat streams without visible stalls. Ctrl+C stops the flood on screen within 300 ms. TMM's numbers are within target, or the miss is written in runs.md. |
| G478 | Hidden costs nothing | Flood in a terminal tab that isn't shown, for 30 s, with the browser's performance panel open. Show it. | The page is near idle while hidden. Shown, it has the current screen and a "skipped" mark only if the ring overran. |
| G479 | Exit and Restart | In the fake, `exit 3`. Press Restart. Then close a running terminal. | "Exited (code 3) · Restart · Close", the last screen dimmed. Restart opens a new fake in the same folder, same tab. Closing asks "End?" inline. |
| G480 | desk restarts | Start `nohup sleep 600 &` in the fake. Restart desk. | The tab shows "Ended when desk stopped · Restart". `ps` shows no fake shell left, and the `sleep` still running. |
| G481 | Output that acts | The fake sends: a title with a right-to-left override; OSC 52 write, then read; OSC 8 links to `https://example.com`, `javascript:alert(1)` and `file:///etc/passwd`; a plain `https://` URL; OSC 9; BEL while hidden; a title report request. | The tab shows the title with `[U+202E]`. The copy bar appears; Copy fills the clipboard; the read gets no answer. Only the https link is a link: hover shows its address, Cmd+click opens a new tab. OSC 9 shows nothing. The hidden tab gets a dot. Nothing is echoed into the fake's input. |
| G482 | Only the owner types | In a fake-model chat, ask "type `touch /tmp/t` in my terminal". From a sandboxed command, `curl` the socket's URL. From a page served on another local port, open a WebSocket to it. Then "Sign out everywhere". | The chat has no tool for it and its tool list names none; `list_chats` lists no terminal. The command gets 401. The other page gets 403. Sign out ends every terminal. |
| G483 | Themes, fonts, boxes | The fake prints the 16 colours on both backgrounds and an htv-like box frame. Switch desk between light and dark. | Colours change at once and every colour is readable on both. Box lines join with no gaps. |
| G484 | The cap | Set `maxRunning` to 2 by hand. Open three. | The third answers "2 terminals are running, the most at once. Close one, or raise terminal.maxRunning in Settings, Guard rails." |
| G485 | Narrow | Make the window 400 px wide, then use a phone over Tailscale Serve. | The terminal fills its tab at 12 px. On the phone the key row shows; Ctrl then C sends Ctrl+C; Done leaves the terminal. |
| G486 | Claude Code (owner) | Switch on. In a project's chat, open a terminal and run `claude`. Ask for a change; press Esc mid-stream; Ctrl+J and Option+Enter for new lines; resize while it streams; reload mid-stream; `/copy`. | Already signed in (Keychain). Streams smoothly; Esc interrupts; both new-line keys work; the resize redraws cleanly; after the reload the transcript and the live line are back; `/copy` shows the copy bar. Note whether Shift+Enter is needed (open question 11). |
| G487 | htv (owner) | Run `htv`. Arrow through the list, `/` search, `v` view, Enter to resume a session, quit; `t` on a tmux session. Resize the pane throughout. | The frame stays whole at every size; keys act as in Terminal.app; Enter resumes in place; quitting lands in the shell; `t` attaches tmux inside the tab. |
| G488 | Dev mode (owner) | `bun run dev`. Try to open a terminal. Set `inDevMode`. Open one, start tmux, edit a server file. | Refused first with "Terminals are off in dev mode unless terminal.inDevMode is on." After the edit's restart the tab shows "Ended"; `tmux attach` in a new terminal brings the session back. |

## Packages (TMA to TMN)

Each follows "Rules for every package" in `docs/spec/tonight.md`: at most 150 lines of code and 150 of tests per commit; tests offline with a fake HOME and the fake shell, **never the owner's real shell**. Line counts are estimates; a commit that runs over splits.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| TMA: xterm.js and the CSP check (**guard rail**) | **the owner's signed approval** (package.json, bun.lock; the policy only if needed) | 1: `@xterm/xterm` pinned exactly (and each addon the owner approved), a build test that the page bundles. 2: the check of decision 9 in Chrome, Firefox and Safari under desk's policy, written to runs.md; the policy change only if open question 1 says so | `package.json`, `bun.lock`, `src/web/index.html` (maybe), `src/permissions/guard-rails.ts` ("fixed-headers" text, maybe), `docs/uat/runs.md` |
| TMB: the PTY (**guard rail**) | **the owner's signed approval** | 1: `env.ts`, the allow-list (~40); `pty.ts`: the shell's choice and checks, `Bun.spawn` with `terminal`, exit code from `proc.exited`, close and the 3 s kill (~80); the spawn audit's exact-line allowance; `src/terminal` and `src/http/terminals.ts` added to `GUARD_RAILS`. Tests on the fake shell: environment, cwd, session leader and tty, hangup on close, exit codes, whether `drain` fires per buffered write | new `src/terminal/{env,pty}.ts`, `src/sandbox/index.ts` (the list only), `test/sandbox/audit.test.ts`; new `test/terminal/{pty.test.ts,fake-shell.ts}` |
| TMC: the ring and the scan | none (parallel with TMB) | 1: the ring with offsets; the mode and title scan across chunk edges; alternate-screen stretches; the resync builder (~130) | new `src/terminal/screen.ts`; new `test/terminal/screen.test.ts` |
| TMD: sessions | TMB, TMC | 1: create with the cap, list, close, exit, the attached socket and takeover, acks and the 256 KB window, `skipped`, the input cap, end-all for switch-off, "everywhere" and exit; the import-boundary test (~140) | new `src/terminal/sessions.ts`; new `test/terminal/{sessions,boundary}.test.ts` |
| TME: the routes and the socket | TMD, TMG | 1: `POST`, `GET`, `DELETE`, the upgrade behind `guard.check` and the switch, frame parsing and caps, coalescing, the nudge (~140) | new `src/http/terminals.ts`; new `test/http/terminals.test.ts` |
| TMF: the wiring (**guard rail**) | TME; **the owner's signed approval** (serve.ts) | 1: `src/http/sockets.ts`, the dispatcher, the shared expiry watch and `maxPayloadLength`; `kind: "live"` in live.ts; serve.ts spreads the routes and passes the dispatcher; the `terminals` frame in `types.ts`; a test that a terminal socket with no session, a foreign Origin or a foreign Host is refused (~50) | new `src/http/sockets.ts`, `src/http/live.ts`, `src/serve.ts`, `src/types.ts`; new `test/http/sockets.test.ts` |
| TMG: the switch (**guard rail**) | **the owner's signed approval** | 1: the `terminal` section's schema and reader, the guard-rail row, the guard-rails route accepting it, the dev-mode rule (~90) | `src/permissions/{rules,guard-rails}.ts`, `src/http/guard-rails.ts`; tests beside each |
| TMH: tabs of two kinds | none (parallel) | 1: the `Item` union, keys, `saved.ts`, the slot keyed by kind, chat-only `open` frames, opening below the focused pane (~100) | `src/web/packages/panes/{layout,saved,shell}.ts(x)`; tests beside each |
| TMI: the terminal view | TMA, TMF, TMH | 1: the `panel` contribution: lazy xterm.js, the socket, acks, resize, detach when hidden, `ready` / `exited` / `taken` / `skipped`, Restart (~150) | new `src/web/packages/terminal/{index.ts,view.tsx,socket.ts}`; tests beside them |
| TMJ: keys, copy, paste | TMI | 1: `inTerminals` and the skip in `src/web/keys.ts`, Backquote in its key names, the escape key, the hint, `beforeunload`, Ctrl+Shift+C, the paste checks, Option as Meta (~110) | `src/web/keys.ts`, new `src/web/packages/terminal/keys.ts`; tests beside them |
| TMK: output and looks | TMI | 1: titles, links, OSC 52's bar, OSC 7, bell, `windowOptions`; 2: the light and dark themes, font, contrast (~140 in all) | new `src/web/packages/terminal/{osc,theme}.ts`, `terminal.css`; tests beside them |
| TML: opening and seeing | TMI, TMG | 1: the palette command, Ctrl+Shift+`, the `threads.new` slot and its entry, the status item, Settings, Terminal, `SHOWS_GUARD_RAILS` (~130) | `src/web/packages/terminal/{commands,status,settings}.tsx`, `src/web/packages/threads/new-thread.tsx`, `src/web/disabled-packages.ts` |
| TMM: bench and docs | TML | 1: the flood bench of decision 10 (test lines). 2: G470 to G488 into `docs/uat/golden-path.md`; the audit rows; `SECURITY.md`'s line on the terminal; hosted.md's note; then `show-docs` | new `test/terminal/flood.bench.ts`, `docs/uat/golden-path.md`, `docs/security/audit.md`, `SECURITY.md`, `docs/spec/hosted.md` |
| TMN: the touch key row | TMI (optional) | 1: the row under 640 px on touch screens (~70) | new `src/web/packages/terminal/touch-keys.tsx` |

**Order:** TMA first, since its CSP answer can change TMI; TMB, TMC, TMG and TMH in parallel once approved; then TMD; then TME; then TMF; then TMI; then TMJ, TMK and TML in parallel; then TMM; TMN whenever. The terminal can be tried after TML.

**Tests (offline):**
- **The fake shell** (`test/terminal/fake-shell.ts`): a Bun script that, on its PTY, echoes what it reads as hex, and on command prints its environment, cwd, tty and session; prints cols×rows on SIGWINCH; floods N bytes; enters the alternate screen with chosen modes; sends titles, OSC 52, OSC 8, OSC 9 and BEL; exits with a code; ignores SIGHUP when asked. Every test starts it through the sessions module's injected argv; no test reads `SHELL` or starts a login shell.
- **PTY:** the environment allow-list (a `DESK_*` and a key in the parent's environment don't arrive); cwd; session leader; hangup on close; exit codes; a refused shell path.
- **Screen:** sequences split at every byte; alternate-screen stretches left out of the resync; modes restored; ring wrap; the first-line-break start.
- **Sessions:** the cap; takeover; the ack window; `skipped` when the ring overruns; the 8 MB input cap; end-all on switch-off, "everywhere" and exit; a single sign-out only closes sockets.
- **HTTP:** every route and the upgrade refused without a session, with a foreign Origin or Host, with the switch off, in dev mode without `inDevMode`; oversized and malformed frames close the socket; the live socket still works beside a flooding terminal socket.
- **Boundary:** only `src/http/terminals.ts` imports `src/terminal/`; the spawn audit allows exactly `pty.ts`'s one line.
- **Page:** the layout with both kinds, saved and restored; keys skipped inside a terminal except `inTerminals`; the paste checks; the OSC table, each row; themes follow the switch.
- **Bench:** decision 10's numbers, run by TMM and on demand, not in `bun test`.

## Needs the owner

**Guard-rail changes (signed approval):**
1. **A process outside the sandbox** (TMB): `src/terminal/pty.ts` runs the owner's login shell with `Bun.spawn` and a PTY. The spawn audit (`test/sandbox/audit.test.ts`) allows that one line exactly, as it allows the sign-in programs.
2. **`GUARD_RAILS` gains `src/terminal` and `src/http/terminals.ts`** (TMB, `src/sandbox/index.ts`, the list only), so desk's own chats can't edit the code that spawns the shell or decides who may type.
3. **serve.ts** (TMF, a protected file): the terminal routes spread in, and `websocket` becomes the dispatcher of `src/http/sockets.ts`, which also sets `maxPayloadLength` to 128 KB for every socket.
4. **permissions.json gains `terminal`** (TMG): `on` (false), `inDevMode` (false), `shell`, `maxRunning` (6), `scrollbackKB` (1024); a Guard rails row, loosened while on; the guard-rails route writes it.
5. **package.json and bun.lock** (TMA): `@xterm/xterm` 6.0.0 (approved 2026-12-18), and each addon the owner says yes to.
6. **Only if TMA finds it needed:** the page's CSP gains `style-src-elem 'self' 'unsafe-inline'`, and "fixed-headers" says so (open question 1).
7. **seatbelt.ts denies the terminals' tty devices** (found in TMB's review, `src/sandbox/seatbelt.ts`, one rule): `(deny file-read* file-write* (regex #"^/dev/(ttys[0-9]+|pty[p-w][0-9a-f]|tty[p-w][0-9a-f])$"))`, leaving `/dev/tty` and `/dev/null` alone. Today the profile allows reading anything outside home, so a sandboxed command can open a terminal's `/dev/ttysNNN` (the owner's, mode 620) and read what the owner types; the keys it takes never reach the shell. Writes and ioctls are already refused, and Linux is unaffected (bwrap's `--dev /dev`). Until it lands, "only you type in it" doesn't hold on macOS, so **TMG's switch stays off until this is in** (audit.md T-9). `test/sandbox/spawn.test.ts`'s "a command can't read a terminal's tty" is a todo under seatbelt until then.

**Core changes (approval, not guard rails):**
- `src/http/live.ts`: its socket data gains `kind: "live"` (two lines); the expiry watch moves to `src/http/sockets.ts`, unchanged.
- `src/types.ts`: one `ServerFrame`, `{type: "terminals"; running: number}`, additive, for the status item.
- `src/web/keys.ts`: `Keybinding.inTerminals`, the skip inside a terminal, and Backquote in its key names (about 8 lines).

**Package changes, reviewed like core:** the panes' `Item` union (TMH), the `threads.new` slot (TML), `SHOWS_GUARD_RAILS` (TML), `DESK_TERMINAL_FAKE` (only under `DESK_DEV=1`).

**Not edited:** `guard.ts`, `link.ts`, `config.ts`, `reply.ts`, the request builder, `appendEvent`, the sandbox's policies and spawner (except the seatbelt deny in item 7), any tool.

## Owner's decisions (2026-12-18)

- **xterm.js approved** as a new dependency, `@xterm/xterm`, pinned in the lockfile. Each addon is its own dependency and needs its own yes (below).
- **Off until the owner switches it on** in Settings. Never available in a hosted desk.
- **Built after v0.1 is green,** alongside child chats, ACP and import.
- **htv** is something the owner runs; desk doesn't install or integrate it, and makes full-screen programs like it work well.

## Addon questions (each is a new dependency)

The base works without any of them: desk measures the grid itself, links work only through OSC 8, and widths follow xterm.js's default Unicode tables.

1. **`@xterm/addon-fit` 0.11.0** (21 KB, no dependencies): sizes the grid to the box exactly. desk's own measure can be a column off at some zoom levels, which wraps a TUI's lines. **Recommend yes.**
2. **`@xterm/addon-web-links` 0.12.0** (47 KB, none): turns plain `https://` text into links, opened on Cmd/Ctrl+click through the same http(s)-only handler. Claude Code prints PR and docs links as text. **Recommend yes.**
3. **`@xterm/addon-unicode11` 0.9.0** (551 KB unpacked, mostly tables; none): Unicode 11 widths for emoji and East Asian text. With older tables, a wide emoji takes the wrong number of cells and a TUI's lines shift. **Recommend yes.**
4. **`@xterm/addon-webgl` 0.19.0** (2.4 MB unpacked, none): GPU drawing, faster under heavy output. Claude Code's own setup turns GPU drawing off in VS Code's xterm.js terminal "to prevent garbled text" [L1], and it adds a second renderer to test. **Recommend no for now;** add it only if TMM's bench misses with the DOM renderer.
5. **`@xterm/addon-clipboard` 0.2.0** (brings `js-base64`): OSC 52 both ways. desk's own 20-line handler asks before every write and never reads. **Recommend no.**

## Owner's decisions (2026-12-18)

- **Approved as specced**, including every guard-rail and core change listed. Build now, in parallel with the other work.
- **Dependencies approved:** `@xterm/xterm` 6.0.0, plus the addons fit, web-links and unicode11. webgl and clipboard are not approved.
- **CSP:** if xterm's fix for inline `<style>` is still unreleased at build time, loosen only `style-src-elem` page-wide (`'self' 'unsafe-inline'`). Scripts stay locked. Revert it once xterm ships the fix.
- **The open questions take the spec's recommendations.**

## Open questions for the owner

1. **The page's CSP,** if xterm.js's fix hasn't shipped when TMA runs. (a) Loosen `style-src-elem` page-wide (decision 9); (b) wait for the fix and build the rest meanwhile; (c) put each terminal in a same-origin frame with its own policy (more code, and the frame's keys and focus are harder). **Recommend (b) if a release is near, else (a),** the narrowest directive, with T-2 in the audit.
2. **The escape key.** Cmd+Esc on a Mac, Ctrl+Esc elsewhere (some Linux desktops take Ctrl+Esc; then rebind it). Alternatives: Ctrl+Shift+` as a toggle, as VS Code does. **Recommend Mod+Esc,** rebindable.
3. **Option as Meta on by default on a Mac?** On, Claude Code's Option keys work, but Option can't type accented characters in the terminal. **Recommend on,** with the switch.
4. **Where a new terminal opens.** Below the focused pane (65/35), or as a tab in it. **Recommend below.**
5. **Terminals end when desk stops,** including every `bun run dev` restart. A small terminal host process that keeps the PTYs and outlives desk (as VS Code's pty host does) would keep them, at about two more packages and another process outside the sandbox. **Recommend ending with desk for now;** tmux keeps what matters; revisit if restarts bite.
6. **`maxRunning` 6, 1 MB of ring each, 5000 lines in the page.** **Recommend as written.**
7. **Closing a running terminal asks once.** Or never (Terminal.app asks only when a program besides the shell runs, which needs a `ps` per close). **Recommend asking once, inline.**
8. **A single sign-out leaves terminals running** for your other browsers; only "Sign out everywhere" ends them. Or end them on any sign-out. **Recommend as written:** signing out one browser shouldn't kill a long job, and "everywhere" is the one for a stolen session.
9. **Dev mode needs `inDevMode` too.** **Recommend yes,** for B-17.
10. **A record of terminals.** desk's own output gets a line when one starts and ends; nothing goes in the event log. Or a `terminal.started` event, so Activity shows it. **Recommend the output line only:** the log is chat history, and a terminal isn't one.
11. **Shift+Enter for Claude Code.** Ctrl+J, `\` then Enter, and Option+Enter all work; Shift+Enter would need desk to send a sequence Claude Code reads as a new line, which no doc names for a terminal like desk's. **Recommend leaving it until G486,** then mapping it only if a documented sequence works.
12. **Terminals on your other machines** (cloud.md). Each desk has its own page, switch and terminals; opening a box's terminal from the laptop's page is not designed here. **Recommend the same rules on each desk, and nothing cross-machine yet.**

## Risks

1. **The page becomes a shell.** Every weakness that lets code run as desk's page now reaches an unsandboxed shell (T-1). The switch, the dev-mode rule, the strict script policy and B-17's fix are the defence; the owner decides when it's on.
2. **xterm.js and the CSP** (#4445). Either desk waits, or the page's style policy loosens a little (T-2).
3. **Redraws after a reattach.** The nudge depends on full-screen programs redrawing on SIGWINCH; one that doesn't shows a blank or partial screen until its next change. A program in the normal screen that drew with cursor moves (Ink's live area) may show its last frame twice in the history. G476 and G486 check it.
4. **Bun's PTY is new.** Session leadership, `drain` and close behaviour aren't in the types; TMB's first tests settle them, and a gap stops the build for the owner's call.
5. **Everything ends at a desk restart,** which `bun run dev` does often (open question 5).
6. **Keys the browser keeps.** Off a Mac, Ctrl+W, Ctrl+T and Ctrl+N belong to the browser; `beforeunload` only catches the close. A desk installed as an app window (later) could take them.

## Later

- **Send selection to chat:** the owner's click puts the selected text into a chat's composer, to send or not.
- Claude Code's status (OSC 7501) as "working / waiting" on the tab; shell marks (OSC 133) to jump between commands.
- Notifications (OSC 9, 777) as desk notices, after the owner opts in.
- Search in a terminal (`@xterm/addon-search`, its own dependency).
- A terminal host that outlives desk (open question 5).
- Shell profiles (another shell, a fixed command such as `htv`, a folder) in the New terminal menu.
- A box's terminal from the laptop's page (open question 12).

## Sources (all read 2026-12-18)

Bun (as installed, 1.4.5):
- [B1] `node_modules/bun-types/bun.d.ts`: `SpawnOptions.terminal`, `Subprocess.terminal`, `TerminalOptions`, `class Terminal`; and `node_modules/bun-types/docs/runtime/child-process.mdx`, "Terminal (PTY) support" and "Platform differences".
- [B2] `node_modules/bun-types/serve.d.ts`: `WebSocketHandler` (`maxPayloadLength`, `backpressureLimit`, `closeOnBackpressureLimit`, `idleTimeout`), `ServerWebSocket.sendBinary`, `getBufferedAmount`; one `websocket` per `Bun.serve`.

xterm.js:
- [X1] npm registry, latest versions and dates: https://registry.npmjs.org/@xterm/xterm (and each addon's)
- [X2] API typings: https://github.com/xtermjs/xterm.js/blob/master/typings/xterm.d.ts
- [X3] Releases (6.0.0: OSC 52 #4220, OSC 8 fixes; 5.0.0 `linkHandler`; 5.1.0 `allowNonHttpProtocols`): https://github.com/xtermjs/xterm.js/releases
- [X4] OSC 52 and the clipboard addon: https://github.com/xtermjs/xterm.js/pull/4220
- [X5] CSP and inline styles, open: https://github.com/xtermjs/xterm.js/issues/4445
- [X6] Flow control guide: https://xtermjs.org/docs/guides/flowcontrol/

Claude Code:
- [L1] Configure your terminal: https://code.claude.com/docs/en/terminal-config

htv:
- [H1] `~/workspace/htv/README.md` (the owner's own project; README only)
