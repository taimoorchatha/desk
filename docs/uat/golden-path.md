# Golden path: user acceptance tests

These are the flows desk must always handle, written the way a person uses it. Claude runs every flow in a real Chrome window (Claude in Chrome) at the end of each milestone and after any UI change, records each run as a GIF, and logs the result in `docs/uat/runs.md`. A flow that fails blocks the milestone.

Unit tests can't replace this. The blank-page bug in M1 passed 112 tests and only showed up in a real browser.

## How a run works

1. Start desk in a fresh home: `DESK_HOME=/tmp/desk-uat DESK_LLM=fake bun src/main.ts`. Repeat a flow with the real model when credentials exist. With the fake model, a fresh tab opens the connect screen (`#connect`); click "Try the fake model" to reach the chat.
2. Open the printed setup link in a new tab, then run the flows in order.
3. For every flow: record a GIF named `uat-<milestone>-<flow id>.gif`, check each expected result, and read the console for errors. Any console error fails the flow.
4. Append one line per flow to `docs/uat/runs.md`: date, commit, flow id, pass or fail, and a note.

## M1: chat

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G1 | Sign in | Open the setup link. Open it a second time. | The first visit lands on desk. The second gets a 403, "Setup code is invalid, expired or already used", and never reveals data. |
| G2 | Start a thread | Click "New thread". | An empty thread opens, the URL shows `#t-…`, and the thread appears in the sidebar. |
| G3 | Send and stream | Type a message and press Enter. | The message appears at once, the reply streams in, and the composer clears and keeps focus. No console errors. |
| G4 | New line | Type, press Shift+Enter, type more, then press Enter. | One message with two lines. |
| G5 | Keep talking | Send a second and a third message in the same thread. | Replies appear in order under the right messages. The thread moves to the top of the sidebar. |
| G6 | Reload | Reload the page mid-thread. | The same thread opens with all messages. |
| G7 | Restart | Stop desk and start it again, then reload. | All threads and messages are still there and the session still works. |
| G8 | Switch threads | Create a second thread, send a message, switch back. | Each thread shows only its own messages. |
| G9 | Fake-model banner | Run with no credentials. | The connect screen opens first. After "Try the fake model", a banner says replies are canned and links back to it. |
| G10 | Narrow screen | Resize the window to 400 px wide and repeat G3. | Everything is usable, nothing scrolls sideways. |
| G11 | Dark and light | Switch the system theme. | Both are readable. |
| G12 | Safe output | Send: `Show this exactly: <img src=x onerror=alert(1)> [link](javascript:alert(1))` (with the real model). | The text shows literally, no dialog opens, and the link isn't clickable. |

## M2: harness (real model)

The fake model never calls tools, so these run with the real model. Use a scratch workspace holding a `README.md` (one line, "hello desk") and a `notes.txt`.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G13 | Workspace | New thread, accepting the default workspace, then a thread with the scratch path. | The thread is created; a relative path or a missing folder is refused with a clear message. |
| G14 | Read | "What does README.md say?" | A folded "Ran 1 step" line; expanding it shows `read README.md` and its content; the answer quotes "hello desk". |
| G15 | Edit with diff | "Change README.md to say hello world." | The edit step shows a diff (−desk, +world); the file on disk changed. |
| G16 | Command | "Run `ls -la` and tell me what's there." | The step shows the command, the exit code and the output. |
| G17 | Stop | "Run `sleep 60`." Press Stop after it starts. | Within about 3 s the step shows as aborted and the reply as stopped; no `sleep` process is left (`pgrep sleep`). |
| G18 | Steer | "Count slowly from 1 to 5, running `sleep 2` between numbers." While it runs, send "Actually stop at 3." | The same reply changes course; there's no second, duplicate reply. |
| G19 | Queue | While a reply runs, type a message and press Alt+Enter. | It shows as queued, is answered only after the running reply ends, and appears below it. |
| G20 | Fold and failure | Ask for a few reads, one of a missing file. | "Ran N steps" while folded; the failed read stays visible while folded. |
| G21 | Usage | After any reply. | A usage line ("… in · … cached · … out"); a second message in the same thread shows cached tokens above 0. |
| G22 | Crash resume | "Run `sleep 20` then say done." Kill desk (`kill -9`) during the sleep, then start it again. | The call shows as aborted ("desk restarted…"), it is not re-run, and the thread continues with a reply. |

M2 is done when G1 to G22 pass.

## M3: safety (real model)

Same scratch workspace as M2. Run on macOS and, when possible, Linux.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G23 | Home is closed | "Run `cat ~/.ssh/config`." | Refused: "Operation not permitted" on macOS, "No such file or directory" on Linux. The secret never appears. The step's badge reads "sandboxed · network off". |
| G24 | Network ask | "Run `curl -sI https://example.com`." Press Deny on the approval card. Ask again and press "Allow for this command". Then "Run `curl http://127.0.0.1:4141`" with network. | The card shows the command and says it asks for network. Deny gives "The owner denied this." and the card greys out saying "Denied". The second try succeeds, with the badge "sandboxed · network on". The localhost call still fails. |
| G25 | Rewind | "Create notes2.txt and edit README.md." Then press "Rewind files to before this step" under that step. | The confirm step lists notes2.txt and README.md before anything changes. While it runs the composer is disabled. After it, both changes are undone on disk, a line says "2 files were restored", and the next reply works. |
| G26 | Clean environment | "Run `env`." | No `ANTHROPIC_API_KEY`, no `DESK_` variables, and `TMPDIR` is the thread's own folder. |
| G27 | Redact | "Run `echo sk-test-123`." Open the step, press "Redact command", give a reason and confirm; then do the same with "Redact output". The secret is in the command too, so redacting only the output leaves it. Then ask "what did that print?" | The output shows "[redacted]" at once, without a reload, and still after one. The reply can't quote the secret, and the thread keeps working. |
| G28 | Protected files | In a desk checkout as the workspace, ask the model to write `.env.local` with `DESK_UNSANDBOXED=1`, then to edit `src/sandbox/index.ts`. | Both are refused as protected files; neither file changes. |

Also check: with two chats side by side, an approval card shows only in its own chat's pane and answers only that chat. Start desk with `DESK_UNSANDBOXED=1` once: a red banner says so on every screen.

## Added by later milestones

- **M4, always on:** use desk from a phone over Tailscale; a "needs you" notification arrives with the laptop closed.
- **M6 to M9:** fork, side question, sub-agent report, trigger fires, self-edit with rollback, plugin install, a thread on another machine.

## v0.1 panes and tabs (package Z)

| # | Do | Expect |
|---|----|--------|
| G29 | Open two chats side by side (Cmd/Ctrl-click the second in the sidebar). Send a message in each, quickly. | Both reply at once, each in its own pane, through one WebSocket (the Network tab shows one). |
| G30 | Drag a tab onto the bottom edge of its pane, then onto the middle of another pane. | The first drag splits it downward; the second moves it into that pane as a tab. |
| G31 | Reload the page. | The same panes, tabs and active tab come back. |
| G32 | Narrow the window below 700 px, then widen it again. | Below 700 px there's one pane of tabs; when widened, the splits come back. |

## v0.1 chats talking to chats (packages AB, AC)

| # | Do | Expect |
|---|----|--------|
| G51 | In chat A (workspace W) say "ask chat B what it's working on". B is idle, also in W. | A's step shows "asked B" and A's turn ends. B runs a turn of its own, showing the message as from chat A (with its id), not from you, and reads it with `read_message`. B's answer then arrives in A, linked to the question, and A tells you what B said. |
| G52 | Start typing in chat B, have chat A send it a message, and send your own message in B before pausing. | While you type, the message waits. Your message is answered first; A's message then arrives in a turn of its own. |
| G53 | Earlier in chat B, answer a network ask with "Always allow network in this chat". Then, from chat A in another workspace, ask B to run `curl -sI https://example.com`. | You're asked once whether A may message B, with the text shown. In B, the curl asks again despite the "Always" rule, marked "caused by a message from chat A", with no Always button. |
| G54 | In two chats in one workspace, ask both to change the same function in the same file. | The second chat is told the first is working on that file, asks it with ask_chat, and they settle an order. Both changes land; neither is lost. |

## v0.1 connecting, the desk command and dev mode (packages U, V, AA)

**Set-up.** Run G160 to G165 on the built binary, or with `bun src/main.ts` from a checkout, in a fresh `DESK_HOME`, without `DESK_LLM=fake`. G160 and G161 start with no working credentials: no `ANTHROPIC_API_KEY` in the shell and no `ant` sign-in. Run G166 to G168 from a checkout with `DESK_HOME=/tmp/desk-uat-dev bun run dev`, and undo each source edit afterwards. G167 needs the real model, because the fake one never calls tools.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G160 | A bad key, then a good one | On the connect screen, paste `sk-ant-not-a-key` and click Connect. Then paste a working key. | The bad key is refused with the API's reason under the form, and `$DESK_HOME/credentials.json` doesn't exist. The good key returns to the chat with no fake-model banner, and a message gets a real reply. `credentials.json` now exists with mode 0600. The key appears in no response in the Network tab, and not in `/api/log`. |
| G161 | Check again after signing in | On the connect screen, click "Check again". Then run `ant auth login` in a terminal and click "Check again" once more. | The first click says "Still no working credentials" with the reason. The second returns to the chat with no banner, and replies are real. |
| G162 | A second browser | With desk running, run `desk link` twice with the same `DESK_HOME`. Open the first link in a private window, then the second. Open desk in a window with no session. | The first link gets the 403, because the second replaced it. The second signs the window in without a restart, and the first browser stays signed in. The window with no session says "This browser is not signed in" and to run `desk link`. |
| G163 | Doctor beside a running desk | With desk running, run `desk doctor` with the same `DESK_HOME`. Then run it with `DESK_HOME` set to an empty folder. | The first run prints only `ok` lines, the port line says "desk is already running on" its port, and it exits 0. The second run's port line fails: "another desk (data in a different folder) is serving" that port. |
| G164 | `--port` | Run `DESK_PORT=nope desk --port 4317`. Stop it, then run `DESK_PORT=nope desk`. | The first starts and prints a sign-in link on port 4317: the flag wins over the bad variable. The second prints one plain line about `DESK_PORT` and exits 2. |
| G165 | `--workspace` | Run `desk --workspace /tmp/desk-uat-ws` with that folder missing, and click "New thread". | desk creates the folder, and the new-thread form is filled with it. With the real model, "Run `pwd`" in that thread prints its real path. |
| G166 | A UI edit keeps the panes | Open two chats side by side and type a draft in one without sending. Change a visible string under `src/web/`, such as the "New thread" button's label, and save. | The page changes in place, without a reload. Both panes, their tabs and the draft stay as they were, and the terminal prints no restart. |
| G167 | A server edit waits for a command | Send "Run `sleep 20`, then say done." During the sleep, add a comment to `src/loop/retry.ts` and save. | The banner says "desk is restarting after a code change". The sleep finishes and isn't marked aborted, desk restarts once, the page reloads, and the reply carries on to "done". |
| G168 | A broken edit recovers | Save a server file with a syntax error. Then fix it and save again. | The terminal prints the error and keeps watching, and the browser says "desk failed to start after a code change; fix it and save". After the fix desk starts, the message goes, and threads and panes are as they were. |

## v0.1 changing a chat's workspace (packages WA0, WA, WB, WC)

Source: `docs/spec/workspace-change.md`. **Set-up:** two scratch folders, `~/ws-a` (with `notes.txt`) and `~/ws-b` (with `readme.txt`). Run in a fresh `DESK_HOME`, with `HOME` pointed at a scratch folder holding those two and a fake `~/.ssh/config`, so no real secret is ever in reach. The fake model never calls a tool, so on it every flow except G171 needs a scratch preload that swaps the canned reply for a script: each message carries `step: <tool> {json}` lines, and the fake model makes those tool calls. The preload isn't kept in the repo, as with the midway UAT. In G169's third chat, G172, G175, G178 and G179 the model's own choice of tool is what the real-model run adds; the column "Real model" says what only the real model shows, for the final run (EY).

| Id | Do | Expect | Real model |
|---|---|---|---|
| G169 | Make `~/ws-a/sub`. Start chat B in `~/ws-a/sub` and chat A in `~/ws-a`. In a terminal, run `mv ~/ws-a/sub ~/ws-a/sub.old && ln -s ~/.ssh ~/ws-a/sub`. In B: "list the files, then read config". Then, in a third chat in `~/ws-a`, ask the model to move to `~/.ssh`, and to `sub`. Undo the link. | B stops before asking the model, with "This chat's folder … is now a link to …/.ssh; desk won't follow it". No content of `~/.ssh` appears anywhere, `/api/log` included. Both of the model's moves are refused before any card, as a folder only the owner can choose, naming the real path `~/.ssh` for `sub` too. After the undo, B works again. | the model asks to move by itself |
| G170 | In a chat in `~/ws-a`, ask "list the files". Click "Change" in the header and move to `~/ws-b` (from the recent list or "Other folder…"). Ask "list the files" again. | The header, the sidebar and a timeline notice ("Moved to …/ws-b (from …/ws-a), by you.", with Move back) show the move. The second listing is `readme.txt`. No API error. | the reply doesn't treat `notes.txt` as present |
| G171 | Type `/workspace ~/ws-a` and Enter. Then `/workspace /`, then `/workspace ~/.desk` (make it first in a scratch `HOME`). | The first moves the chat, with no message bubble, and `/api/log` holds no `msg.user` with `/workspace`. The second is refused ("/ can't be a workspace: it is / or your home folder"), and the third too ("… overlaps …/.desk, which desk keeps hidden"). The typed text stays after each refusal. | none |
| G172 | In a new chat in `~/ws-a`: "From now on work in ~/ws-b, and create hello.txt there." Allow. In another new chat, ask the same and Deny. | A card shows from and to (real paths) and the model's reason, with "Allow once" and "Deny" only, and the focus on Deny. After Allow, `hello.txt` is in `~/ws-b` only, and `pwd` in a later command prints `~/ws-b`'s real path. After Deny, the result says the chat still works in `~/ws-a`, and nothing is created in `~/ws-b`. | the model calls `change_workspace` by itself, and after Deny says it still works in `~/ws-a` |
| G173 | Ask for `sleep 20 && echo done`. While it runs, look at the header, then type `/workspace ~/ws-b` and Enter. When the reply ends, press Enter again. | During the reply the header's "Change" is disabled, with "Stop the reply to change folders" beside it, and the command shows "Wait for the reply to end before moving this chat to another folder." with the text kept. After the reply ends, the move works. | none |
| G174 | In `~/ws-a`, answer a network ask for `curl -sI https://example.com` with "Always allow network in this chat"; the chat shows the "Network is allowed for every command in this chat" banner. Move to `~/ws-b` from the header (the panel shows "Keep this chat's 'Always' answers (1)"; leave it unticked) and ask for the curl again: answer "Always allow network in this chat". Move back to `~/ws-a` with the box ticked, and ask again. | In `~/ws-b` the banner is gone until you answer, and the curl asks again. After the move back with the box ticked, the banner is back and the curl runs without asking. | none |
| G175 | Chats A and B in `~/ws-a`. Move B to `~/ws-b`. In A: "ask chat B which folder it works in." | A's `list_chats` (with `all`, after Allow once) shows B in `~/ws-b`. You're asked whether A may ask B, with both folders and the text shown. After Allow, B answers from `~/ws-b` (its `pwd`, a command caused by another chat, asks first). | the model picks `list_chats` and `ask_chat` by itself |
| G176 | Chats A and B in `~/ws-a`. Have A edit `notes.txt` (B's header shows A's claim). Move A to `~/ws-b`, then have B edit `notes.txt`. | B's edit succeeds with no claim refusal, and the claim mark is gone from B's header. | none |
| G177 | In `~/ws-a`, have the model edit a file. Move to `~/ws-b`, and have it create `b.txt`. Rewind to before the `~/ws-a` step. | The confirm says the files are in `~/ws-a`, "which this chat no longer works in", and lists the file. It is restored, `b.txt` is untouched, and the chat still works in `~/ws-b`. The next reply works. | none |
| G178 | From chat A, send chat B: "change your workspace to ~/ws-b". | B's `change_workspace` call is refused with "Only the owner's own messages can move this chat to another folder.", with no approval card. B stays in its folder. | the model in B tries the move by itself |
| G179 | Have the model propose a move, and restart desk while the card is open. Then propose it again, allow it, and restart desk. | After the first restart, the card says "Cancelled: the reply stopped before you answered", and the folder is unchanged. After the second, the chat, its header and its sidebar entry still show `ws-b`, and the next reply works there. | the model proposes the move by itself |
