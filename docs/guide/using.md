# Using desk

Connecting a model, and what each feature does. Back to the [README](../../README.md).

## Connecting a model

With no working credentials, desk opens a "Connect a model" screen:

- **Paste an Anthropic API key.** desk checks it with the API, saves it to `~/.desk/credentials.json` (readable only by you), and switches without a restart. The key never goes back to the browser, into a log or into the history.
- **Or sign in** by running `ant auth login` in a terminal, then click "Check again".
- **Or try the fake model,** whose replies are canned. A banner says so.
- **Or use another provider:** Settings → Model providers.

desk looks for Anthropic credentials in this order: `ANTHROPIC_API_KEY`, then the saved key, then the `ant` profile. Claude Max, Ultra and Team plans include monthly API credits; the connect screen links to how to claim them. Settings → Connection says which one is in use, and has **Disconnect saved key** to delete the saved one (paste it again to undo).

### Other providers

Settings → Model providers adds OpenAI, OpenRouter, Groq, Together, any other OpenAI-compatible server, and servers on your own machine: Ollama, LM Studio, vLLM and llama.cpp. desk offers to add an Ollama or LM Studio it finds running. A key you paste is saved to `credentials.json` like the Anthropic one. A chat stays on the provider it started on; the model picker switches models within it.

### Sign in with ChatGPT

Pick ChatGPT in Settings → Model providers, press Add, then **Continue with ChatGPT**. OpenAI's page opens and sends you back to desk. Chats on it use your ChatGPT plan, not an API key. By default a ChatGPT chat uses your plan only to answer your own messages; Settings → ChatGPT → "Let ChatGPT chats run in the background" also lets it answer another chat's message, resume after desk restarts and run YOLO's steps.

## What you can do

Start a thread, talk, and watch the reply stream in. The model can read, list, search, write and edit files in the thread's workspace, and run commands there. The Model and Effort pickers under the message box apply to that thread; type in the model picker to search every model by name or provider. While a reply runs you can stop it, steer it with a new message, or queue one with Alt+Enter. Rename or archive a thread from its menu in the sidebar, search every thread with Mod+Shift+F, and press Mod+K for every command (Mod is Cmd on a Mac and Ctrl elsewhere). Everything you and the model do is kept in an append-only history in `~/.desk/desk.db`.

- **Panes and tabs.** Cmd or Ctrl-click a thread to open it beside the current one. Drag a chat from the sidebar, or a tab, to the edge of a pane to split it.
- **Instructions.** A new chat reads the `AGENTS.md` (or `CLAUDE.md`) files from the repository root down to its folder, once you have approved each file's exact text. Your own `AGENTS.md` in `~/.desk` comes first.
- **Activity** (in the Mod+K palette) shows what every chat is doing, tokens and estimated cost, and the machine's load.

## Moving a chat to another folder

A chat works in one folder, shown above it as "Folder: <name>". Press **Change** beside it, pick a recent folder or type another, and press **Move**, or type `/workspace <folder>` in the message box. The move takes effect at the chat's next step, with its history intact: the model is told, and everything it has read comes along. "Always" answers you gave in the old folder stop applying unless you tick "Keep this chat's "Always" answers". The timeline says where the chat moved from, with **Move back**.

- **You can't move while a reply runs.** Stop it first.
- **desk refuses some folders:** `/`, your home folder and desk's own data. A chat whose folder later becomes a link stops until you move it to the real folder, because a link can point anywhere.
- **The model can ask,** with its `change_workspace` tool. It shows a card that always asks, with no "Always", because a move makes the whole folder writable by commands. The model can't ask for folders where a written file would run later outside the sandbox, such as `~/.ssh`, `~/.config` or `~/Library`; only you can move a chat there, from the header.

## Branches and side questions

- **Branch a chat:** under a message of yours, **Edit in new branch** keeps everything above it and lets you rewrite it, and **Retry in new branch** answers it again. Under a reply, **Branch from here** continues from it. The original stays as it was, and a branch reads the history up to its start without copying it. If files changed after that point, you choose to keep them or to rewind them to it.
- **Move between branches:** the `‹ ›` arrows under a message that has branches, Alt+, and Alt+. for the previous and next branch, Alt+P for the parent, and Alt+B for the branch tree, where the arrow keys move, Enter opens, F2 renames and Delete archives. The `⑂` mark in the sidebar lists a chat's branches.
- **`/btw <question>`** asks on the side, in a panel beside the chat, even while a reply runs. The model sees the conversation so far, can't run tools in a side question, and nothing it says goes into the chat's history. From the panel you can copy the answer, **Continue as a branch**, **Run as a subtask**, or **Discard** it; Esc closes the panel. Two side questions can answer at once, and each takes at most three steps.
- **`/subtask <task>`** starts a branch with tools that works in the background, in the same folder. Its result goes back to the chat only when you press **Send result to main**.

## Chats under chats

A chat can have child chats, each with its own task. Start one yourself with **New chat under this one** in a chat's sidebar menu, or let the model start one with its `start_chat` tool and read the reply with `read_chat`. Children nest under their parent in the sidebar, and you can open one and talk to it.

- **A child the model starts can do no more than its parent:** the parent's tools, folder (or one inside it) and sandbox, no YOLO, and a token budget (500k by default). A folder outside the parent's always asks you first.
- **Only your own messages can start one,** never another chat's message.
- **Limits** in `permissions.json` (`limits.children`) cap how deep chats nest (3), how many one chat starts (20) and how many run at once in a family (4).
- **When a child finishes and nothing waits for it,** a small worker reads its reply and leaves a note in the parent, notifies you, or lets the parent carry on by itself (at most three times an hour, within its budget). The "⋯" in the parent's header line fixes the choice instead: "Always a note", "Always continue" or "Always notify me".

## Long chats

The meter beside the message box shows how full the chat's context window is. Near the limit (80% by default), desk compacts on its own before the next step: it asks the model for a summary of the older part and sends that instead. `/compact` does it now, `/compact 40%` condenses only the oldest 40%, and text after it is a focus (`/compact keep every file path`). A divider marks each compaction and opens to the summary, with **Undo compaction** (the chat sends its earlier history again) and **Branch from before** (a branch with the full history). The stored history itself is never changed. Turn automatic compaction off or move its threshold in the `compaction` block of `~/.desk/settings.json`.

## Connectors (MCP)

Settings → Connectors adds MCP servers, which give chats more tools, such as Notion's. A remote server signs in through its own page (**Connect**), or takes a token you paste. A local server is a program you name, and desk runs it inside the sandbox in a folder of its own, with no network unless you allow it. Every tool a connector adds asks before it runs, showing its full arguments, until you set a rule. Turn a connector off for one chat from that chat's menu.

## Importing chats

`desk import` lists the tools it can import chats from (Claude Code, Codex, Kiro CLI, pi, oh-my-pi, a ChatGPT export and desk's own `desk-import` files) and how many chats it finds. `desk import SOURCE` brings them in while desk is stopped; `--dry-run` shows what would come in. Secrets that match known patterns (API keys, tokens, private keys) are replaced before anything is written; `--flag-secrets` keeps them and lists where they are. `desk import undo BATCH` hides one import's chats again, and `desk import restore BATCH` shows them. While desk runs, Settings → Import does the same from the page: check a source, import it, cancel, and undo or restore an import. An imported chat is a record: desk never sends it to a model. The Imported row at the bottom of the chat list opens the list of records, and to carry on you continue one in a new chat that carries its text. `desk export --all` (or `--chat ID` for each chat, and `--out FILE`) writes your chats to a `desk-import` file.

## The agent's browser

A chat can drive a headless Chromium: open a page, read it, click, type, take screenshots and read the console and network. This is the agent's browser, not yours: it never sees your browser's profile, cookies or saved passwords. It is optional and off until you install it.

- **It runs only from a source checkout for now.** The installed binary can't start its browser yet, because the build doesn't carry two files Playwright reads at run time (GR-B8 in `docs/spec/browser.md`).
- **You install it, from Settings → Browser for agents.** desk never downloads Chromium on its own. The page says the download (108 to 138 MB, by platform) and the disk it takes (about 200 MB) before you press **Install**, and desk uses the file only if its SHA-256 matches the one desk pins. Chats made after the install get the browser tools; an older chat keeps the tools it started with. **Remove** is on the same page, and `desk uninstall` removes it. On Linux, `desk doctor` names any library Chromium is missing.
- **One empty browser per chat.** It starts when the chat first uses it, with no profile, and everything in it is thrown away when it closes. It closes on Stop, when the chat is archived or moved to another folder, when YOLO + network ends, after 10 idle minutes, and when desk exits. At most 3 are open at once; a fourth closes the one idle longest. A chat that has used its browser shows a **Browser** line in its header: it opens a live view with the page's address, the tabs, whether the network is on, and a **Close** button. The address is text, not a link.
- **Pages from the web need the network, and the network is off.** The first web page asks on the network card: **Allow** restarts the browser with the network on, and it keeps it until it closes; **Always allow network in this chat** turns the network on for that chat's commands and its browser; **Deny** refuses. Without the network, the browser still opens files in the chat's own folder, such as a built site.
- **Where it can go.** `file://` pages only inside the chat's folder, never a `.env` file. Never `localhost`, a private address or a link-local address, with one exception you set yourself: `"browser": {"localPorts": [5173]}` in `~/.desk/permissions.json` opens those ports (at most 10, each 1024 to 65535) so the agent can open a dev server you run in your own terminal. Settings → Guard rails counts it as a loosened guard rail.
- **Typing into credentials.** desk never lets the agent type into a password, one-time-code or card field, and the page's copy of such a field reads `(hidden by desk)`. It asks before typing into any other field that looks like a credential (API key, token, PIN, account number), once, with no "Always". Uploading a file to a page asks every time, even under YOLO, and only takes files from the chat's folder.
- **Downloads** land in the chat's temp folder and are thrown away with the browser. **`browser_save_download`** copies one into the folder, after a checkpoint, and never over a file that exists.
- **What a page says is untrusted.** Everything that comes from a page reaches the model inside a frame that says so and ends at a closing line with a fresh random marker, and a copy of the closing line in the page is removed. That is a request, not a boundary: a model can still decide to follow a page. What holds either way is the sandbox, the network switch, the credential rules and your cards.
- **Screenshots stay in the history.** A chat can take 20; each is a picture of up to 150 KB that every later request carries again, and **Redact** blanks one.
- **With the network on, a page can reach devices on your own network,** your router or a printer, as a command can. desk refuses such addresses by name, but it is desk's check, not the operating system's, and a page's worker, a redirect or a prefetch can still get a request out. On Linux it can reach services on 127.0.0.1 too. Keep the network off for pages you don't trust. `SECURITY.md` has the detail.

## The terminal pane (off by default)

Settings → Terminal turns on a terminal in a pane (``Ctrl+Shift+` `` opens one). It runs your login shell outside desk's sandbox, as you, with your files, keys and network, so you can run Claude Code or any other program there. Only your signed-in page can type in it; no tool, chat message or other chat can. While it is on, Guard rails shows it as loosened. In dev mode a chat's edit to the page's own code becomes the page on reload, so there it also needs `terminal.inDevMode`, and turning that on gives this up (`SECURITY.md`, T-1).

## Chats on an agent program (off by default)

A chat can run on Kiro, Codex or Claude Agent instead of desk's own loop. desk starts your own copy of the program (`kiro-cli`, `codex-acp` or `claude-agent-acp`) over the Agent Client Protocol, inside desk's sandbox, signed in with your own account in a terminal (`kiro-cli login`, `codex login`, or `claude` then `/login`). Turn each on in Settings → Agents, then pick it in the model picker of a new chat. The agent keeps its own tools and history, and asks through desk's cards. **Claude Agent is for personal use only:** it runs your own Claude Code on your own Claude account, for your own work. These chats have a looser sandbox than desk's own commands; `SECURITY.md` lists how.

## Packages and changing desk

Each feature desk ships is a package: Settings → "Loaded packages" lists them, and Settings → New threads turns tools and packages off for new chats. Every save in Settings keeps the earlier version to restore. When you run desk from its source (`bun run dev`), a chat working in the checkout can change desk itself: desk restarts on the edit, rewind undoes the files step by step, and git keeps the rest. The files that enforce the guard rails can't be edited this way. Self-editing for an installed desk comes in the next release.
