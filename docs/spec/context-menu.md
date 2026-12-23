# Context menu: desk's own right-click menu

Status: **built, 2026-12-20** (packages CMA to CMH; see "As built" for what differs from this text). Approved 2026-12-19 with the recommendations (see "Owner's decisions"); the owner then moved it up ("we can do the right click menu now"). The owner, 2026-12-19: "we will probably need a right click menu that we make our own. so we can create chats (to whichever direction, or as a tab), and other things." **No core file and no guard-rail file changed,** and no new dependency. **Not yet done:** the UAT run of G580 to G594 (`docs/uat/golden-path.md`), and the checks on Firefox, Safari, a PC keyboard and real phones that G591 and G593 hold for the owner's devices. The text below is the design as approved; where the code differs, "As built" says so and the code wins.

**Read first:** `docs/principles.md` (1, 2, 6), `CLAUDE.md` (invariant 6), `docs/spec/ui-packages.md` ("Package-defined slots"), `docs/spec/tonight.md` ("Rules for every package"), `docs/spec/child-chats.md` (decision 2). On main: `src/web/slots.tsx`, `src/web/keys.ts`, `src/web/packages/index.ts`, `src/web/packages/panes/{layout,keys,shell}.ts*`, `src/web/packages/threads/{thread-row,sidebar,new-thread}.tsx`, `src/web/packages/palette/`, `src/web/packages/branches/actions.tsx`, `src/web/packages/tangents/{commands,keys,selection}.ts`, `src/web/packages/safety/redact.tsx`, `src/web/hover-actions.tsx`.

## What the owner gets

- **Right-click almost anything desk draws** and get desk's menu: a chat in the sidebar, a message, a tool step, a pane's tab, a pane's empty space, a selection in a message, a link.
- **New chat, placed where you want it.** New chat ▸ Right, Left, Above, Below, As a tab, in the folder of the chat you right-clicked. Under this chat makes a child chat.
- **The rest of what you do to a thing is there too:** Open in a new pane, Branch from here, Ask on the side, Copy, Copy as Markdown, Rename, Archive, Redact, Split, Close tab.
- **The menu shows each item's key,** taken from desk's keybindings, so the menu teaches the shortcuts and never disagrees with them.
- **The browser's own menu stays where it is worth more:** in the composer and every text field (spellcheck, paste), in the terminal, and anywhere on Shift+right-click.
- **It works from the keyboard** (Shift+F10 or the menu key) and with a screen reader, and by long-press on a touch screen.
- **It is a package.** Turn `context` off and the browser's menu is back everywhere. Every ⋯ menu and button still works, because nothing lives only in this menu.

## What existed before it was built (checked on main, 2026-12-19)

- **No `contextmenu` handler anywhere** in `src/`. Right-click shows the browser's menu.
- **Slots.** `src/web/slots.tsx` keeps the registry. A package may define its own slots, named `<its id>.<something>`; `register` refuses any other name. A contribution to a slot nobody defines is stored and ignored, so contributors don't break when the slot's owner is off. `contributionsOf(name)` reads a slot's contributions without rendering them, as `keys.ts` does for keybindings.
- **Commands and keys.** A `command` is `{id, title, run(ctx, args), ask?}` with `ctx = {store, thread}`. A `keybinding` maps keys such as `Mod+W` to a command id. `src/web/keys.ts` is the only key listener. The palette (Mod+K) lists commands but shows no keys.
- **⋯ menus.** A sidebar row's ⋯ has Rename, New chat under this one, Archive or Restore, and Redact title (with a confirm step). A tab's ⋯ has Split right, Split down and Close. Messages show Copy, Redact and the branch buttons on hover or focus (`WithActions`), and a ⋯ on touch.
- **Panes.** `layout.ts` is pure. `openThread` adds a tab to the main pane, `openBeside` splits right, `moveThread(layout, key, leaf, edge)` moves a tab to any edge of any pane or into its tabs (`"middle"`). The commands in `panes/keys.ts` reach the mounted layout through `attachShell`.
- **New chats.** The palette's New thread posts `{}` to `/api/threads`, then sets `#t-<id>`. "New chat under this one" opens a panel in `new-thread.tsx` and posts `{parent, ...}` only when the owner sends (child chats, built).
- **Archive has no confirm step,** because Restore undoes it. **Redact has one** (a reason and "Redact for good"), on messages, tool steps and titles.
- **Esc.** The palette binds Esc to Stop reply, except when the focus is inside `[role=menu]`, `[role=dialog]`, `details[open]` or a form. A menu with `role="menu"` is already safe from stopping a reply.
- **Links** in replies are drawn by `markdown.tsx` only for http and https, with `target="_blank" rel="noopener noreferrer"`. Model text is never HTML.

## Decisions

### 1. One package, `context`, owns a slot; every other package fills it

- **The `context` package defines the slot `context.menu`** (kind `many`, keyed by `on`). It owns the listener, finding what was clicked, building the list, drawing it, keys, touch and placement. It knows nothing about chats, panes or messages.
- **Each feature contributes its own items,** in its own files: panes its layout items, threads its row items, branches its branch items. The menu is the same API everyone uses (principle 1).
- **Nothing in the core changes.** No new core slot in `slots.tsx`, no change to `keys.ts`, `store.ts` or `hover-actions.tsx`. One line adds `context` to `builtinPackages`.
- **Turned off,** the slot goes, every contribution sleeps, and the browser's menu returns everywhere.

### 2. What was right-clicked: marked elements

A package marks the elements it draws with data attributes. The `context` package reads them; it never guesses from class names.

| Target | Marked by | Attributes |
|---|---|---|
| `chat`: a sidebar row | threads | `data-menu="chat" data-thread` |
| `tab`: a pane's tab | panes | `data-menu="tab" data-tab data-leaf` |
| `pane`: a pane's empty space, or the main area with nothing open | panes | `data-menu="pane" data-leaf` (empty when no pane) |
| `message`: a message or reply | chat | `data-menu="message" data-thread data-event` |
| `tool`: a tool step | tool-timeline | `data-menu="tool" data-thread data-event` |
| `selection`: selected words inside a marked element | found by `context` | none |
| `link`: an `a[href]` inside a marked element, http or https | found by `context` | none |

- **The message mark wraps `WithActions` in a `display: contents` element** in `chat.tsx`, so the hover actions and their buttons sit inside it. Focus on an action button then finds its message, and `hover-actions.tsx` stays untouched.
- **Ids only.** Attributes hold ids that desk made. Everything else (a title, a folder, the text) is read from the store when the menu opens.
- **One target, plus the one around it.** The innermost wins: a selection under the pointer, else a link, else the nearest marked element. A selection or a link inside a message also carries that message as `within`, and the menu lists the message's items after its own, below a separator, as browsers list page items after link items.

```ts
// src/web/packages/context/item.ts: the slot's contract, the only file contributors import.
export type MenuTarget =
  | { kind: "chat"; thread: string }
  | { kind: "tab"; key: string; leaf: string }                // key: a chat's thread, or terminal:<id>
  | { kind: "pane"; leaf: string }                            // "" when no pane is open
  | { kind: "message"; thread: string; event: string }        // thread: the tab's, which may be a branch
  | { kind: "tool"; thread: string; event: string }           // event: the step's tool.started
  | { kind: "selection"; text: string }
  | { kind: "link"; href: string };

// element: the marked element, for an item that reads what it shows (Copy).
export type Picked = { target: MenuTarget; element: Element; within?: Picked };

// thread: the target's thread, or the URL's for a pane or a terminal tab.
export type MenuContext = CommandContext & { picked: Picked };

export type MenuItem = {
  on: MenuTarget["kind"];
  id: string;                                   // "<package>.<what>", unique
  title: string | ((ctx: MenuContext) => string);
  group?: string;                               // decision 4; "other" if absent
  under?: string;                               // the id of the submenu it sits in
  submenu?: true;                               // opens the items whose `under` names it
  command?: string;                             // runs that command, and shows its key
  run?: (ctx: MenuContext, args: string) => Promise<string | void> | string | void;
  ask?: string;                                 // one line to ask for first, as the palette does
  hidden?: (ctx: MenuContext) => boolean;       // never applies here
  disabled?: (ctx: MenuContext) => string | null; // applies, but not now: the reason
};
```

- **Exactly one of `command`, `run` or `submenu`.** A `command` item runs `command.run({store, thread}, args)` with the target's thread. An item that names a missing command is hidden, so an item survives its command's package being off without breaking.
- **No `render`.** Items are data, so no package can draw arbitrary UI in the menu, and every menu looks and behaves the same (decision 8).
- **Hidden or disabled.** Hide what never applies to this target (Copy as Markdown on the owner's own message). Disable, with a reason, what applies but can't run now (Ask on the side on an ACP agent chat).
- **A submenu with no visible items is hidden.** An item whose `under` names a missing submenu is hidden.
- **Duplicate ids:** the later one is dropped and logged once, as `register` refuses a duplicate package.
- **A contribution that throws** (in `title`, `hidden` or `disabled`) is left out of that menu and logged; the rest of the menu shows. A broken package fails alone (principle 2).

### 3. Where the browser's menu stays

The listener runs these checks in order. Any "browser" ends it without `preventDefault`.

1. **Shift is held: browser.** The escape hatch, on every target, in every browser. Firefox already does this by itself.
2. **The event isn't trusted** (`!event.isTrusted`): browser. Nothing but the owner's own click opens desk's menu.
3. **A text field** (`isTextField`, so the composer, the sidebar search, rename fields, Settings inputs): browser. Spellcheck, paste and the input's own items work.
4. **Inside a terminal** (`isInTerminal`): browser, or whatever xterm.js and the terminal package do. The terminal is the program's (terminal.md).
5. **No marked target and no target inside one:** browser. Settings, pages and anything unmarked keep the browser's menu (open question 2).
6. **The target has no visible items:** browser. An empty menu never shows.
7. Otherwise: `preventDefault` and open desk's menu at the pointer.

A page can't open the browser's spellcheck suggestions, Inspect or Translate on its own, which is why desk never replaces the menu where those matter.

### 4. The first items

Groups, in this order, with a separator between: `open`, `new`, `branch`, `ask`, `copy`, `edit`, `layout`, `danger`, then any group a package names that isn't listed, in registration order. Within a group, registration order. Labels use desk's existing words, so the menu matches the buttons ("Branch from here", "Ask on the side"). An item that asks something first ends in "…".

**A chat in the sidebar**

| Item | Group | Package | Does (route or command) |
|---|---|---|---|
| Open in a new pane | open | panes | `openBeside`, the same as Cmd-click on the row |
| New chat ▸ | new | panes | submenu |
| Download as Markdown | copy | downloads | the whole chat as one Markdown file, saved as "<title>.md": `GET /api/threads/:id/download`, each message's source in the order the model saw it, a "> Tool:" line per step; the palette's "Download this chat as Markdown" does the same for the open chat (#116) |
| ▸ Right, Left, Above, Below | | panes | `POST /api/threads {workspace: the row's folder}`, then `openAt(layout, thread, reference, edge)` |
| ▸ As a tab | | panes | the same, into the reference pane's tabs |
| ▸ Under this chat | | threads | opens the existing "New chat under" panel for this row (`new-thread.tsx`); `POST /api/threads {parent}` on send |
| Rename… | edit | threads | asks "New title", `POST /api/threads/:id/rename` |
| Archive / Restore | danger | threads | `POST /api/threads/:id/archive`; no confirm, as today, since Restore undoes it |
| Redact title… | danger | threads | opens the row's existing confirm; `POST /api/threads/:id/redact` |

- **The reference pane** is the pane that holds the right-clicked chat, if it's open; otherwise the focused pane.
- **The new chat's folder** is the right-clicked chat's current folder; model and effort are Settings' defaults, as New thread does (open question 3). It is made at once, as New thread's main button does, and opens with its composer focused.
- **`openAt`** is one new pure function in `layout.ts`: a new chat tab split off any edge of a given pane, or added to its tabs. It sits beside `openBeside`, which stays as it is: that one also moves a chat that is already open, and a new chat never is.
- **Disabled:** Right, Left, Above and Below while the panes have collapsed into one (under 700 px, which includes the phone's list of rows): "The window is too narrow for panes side by side." Under this chat on an imported record: "Imported chats can't have chats under them." Too deep is not disabled here, because the limit is the owner's (`children.maxDepth`): the panel shows the route's own refusal on send, as the row's ⋯ does.
- **Hidden:** Under this chat on an archived chat; Redact title when no rename is left to blank; New chat ▸ when the panes package is off. The row's ⋯ still offers New chat under this one then.

**A pane's tab**

| Item | Group | Package | Does |
|---|---|---|---|
| New chat ▸ (the five, as above) | new | panes | in the tab's folder: its chat's folder, or the terminal's |
| ▸ Under this chat | | threads | for a chat tab |
| Rename… | edit | threads | for a chat tab, as on a row |
| Split ▸ Right, Down, Left, Up | layout | panes | `moveThread(layout, key, leaf, edge)`; Right shows `panes.split-right`'s key |
| Minimize pane | layout | panes | `panes.minimize` |
| Close tab | layout | panes | `panes.close`; the chat stays in the sidebar and keeps running |

- **Right-clicking a tab selects it first,** as a left click would (open question 5). Then a key shown beside an item does exactly what the item does, because desk's pane keys act on the focused pane's open tab.
- Split is disabled on a pane's only tab: "This is the pane's only tab."
- Split is disabled under 700 px too, with "The window is too narrow for panes side by side.", since a split would change panes that don't show. The phone's list of rows (`docs/spec/mobile.md`) gives each row header this tab mark (`data-menu="tab" data-tab data-leaf`), so a long-press on a row opens this menu, minus Minimize pane under 700 px. (With Layout: List on a wide window Split is enabled: mobile.md, open question 7.)

**A pane's empty space, or the main area with nothing open**

| Item | Group | Package | Does |
|---|---|---|---|
| New chat ▸ (the five) | new | panes | in the focused chat's folder, or Settings' default folder |
| Restore minimized panes | layout | panes | `panes.restore-all`; disabled with "No pane is minimized." |
| Minimize pane | layout | panes | `panes.minimize`, when there is a pane |

**A message**

| Item | Group | Package | Does |
|---|---|---|---|
| Branch from here (a reply) | branch | branches | the reply's own "Branch from here": `POST /api/threads/:tab/branch {how: "after"}`, with the files form under the message when a later step changed files |
| Retry in new branch, Edit in new branch (your message) | branch | branches | the same buttons' flows |
| Ask on the side about this | ask | tangents | opens the side panel with the message quoted (`showPanel` with a `BtwQuote` of the first 2,000 characters); sends through `/api/threads/:id/btw` |
| Copy | copy | chat | the message as shown, as plain text (the rendered element's `innerText`) |
| Copy as Markdown | copy | chat | a reply's text as the API returned it, the same text its hover "Copy as Markdown" button copies (its hover Copy copies the reply as shown, as the Copy above does); hidden on your own messages, which are plain text already |
| Redact message… | danger | redact | opens the existing reason and confirm form under the message |

- **Branch and Redact reuse their buttons' flows,** not copies of them. Each package adds a small signal in its own file (`requestBranch(event, how)` in `branches/actions.tsx`, `requestRedact(event, part)` in `safety/redact.tsx`) that the mounted component for that event answers, exactly as if its button were clicked. The confirm and files forms stay where they are today.
- **Ask on the side** is disabled on an agent chat with tangents' own refusal ("This chat runs on …, which keeps its own history, so it can't take a side question or subtask.") and hidden inside a side question's own thread, as the branch buttons are.

**A tool step**

| Item | Group | Package | Does |
|---|---|---|---|
| Copy command (a shell step) or Copy input (any other tool, as JSON) | copy | tool-timeline | from `tool.started` |
| Copy output | copy | tool-timeline | the text its Copy button copies; disabled while running: "The step hasn't finished." |
| Download file (a write_file or edit_file step) | copy | downloads | the file as it is now in the chat's folder: `GET /api/threads/:tab/download/file?path=…`, the path its diff names, or the step's input path when no diff was kept (a change over 200 KB); checked as the file tools check a path. Hidden on any other step, on a step still running or failed that kept no diff, and on a redacted input (#116) |
| Redact command…, Redact output… | danger | redact | the existing forms |

**A selection, and a link** (each followed by its message's items)

| Item | Group | Package | Does |
|---|---|---|---|
| Copy (a selection) | copy | context | `selection.toString()` |
| Ask on the side about the selection | ask | tangents | `tangents.selection` (Alt+Shift+/), which quotes it; only inside a message |
| Open link | open | context | `window.open(href, "_blank", "noopener,noreferrer")`, as a left click does |
| Copy link address | copy | context | the href |

- **Copy writes in the click itself,** with no `await` before `navigator.clipboard.writeText`, or Safari refuses it. Off localhost and off https the browser has no clipboard API, so Copy is disabled with "The browser allows copying only on https or localhost."
- **The palette gets the new layout commands too:** `panes.new-right`, `-left`, `-above`, `-below` and `-tab`, in the focused chat's folder, with no default keys. So nothing is only in the menu, and the owner can bind them.

### 5. Shortcuts beside items

- **An item with `command` shows that command's key:** the first `keybinding` contribution that names it, in registration order. A package that wants another binding shown lists it first. Panes lists `Alt+W` before `Mod+W` for Close tab, since a browser tab keeps Cmd+W.
- **Only when the key would do the same thing.** On a sidebar row for a chat other than the open one, a key acts on the open chat, so no key is shown.
- **Written for the platform:** `⌥⇧/` on a Mac, `Alt+Shift+/` elsewhere, set as `aria-keyshortcuts` too. The formatting lives in the `context` package; showing keys in the palette as well is under Later.

### 6. Keyboard, focus, touch and screen readers

- **Opening from the keyboard.** The `context` package contributes the command `context.open` with two keybindings, `Shift+F10` and `ContextMenu` (the menu key). Its `when` is true only when the focused element is inside a marked target and not in a text field, so elsewhere the key stays the browser's. The menu opens below the focused element, with its first item focused. A `contextmenu` event the browser also fires for the same press is ignored while the menu is open. Which browsers fire one for these keys is checked in CMB, not assumed.
- **Inside the menu:** Up and Down move, wrapping. Home and End jump. Right or Enter opens a submenu; Left or Esc closes it. Enter or Space runs an item. A typed letter jumps to the next item starting with it (typeahead), and letters typed quickly match a word.
- **Focus stays in the menu** while it is open: Tab and Shift+Tab move like Down and Up, as the palette keeps the page behind out of reach. Esc closes one level at a time. A click outside, a scroll outside, a window resize or blur closes it. On close, focus goes back where it was; after an item that opens a chat, it goes to that chat's composer.
- **Esc never stops a reply** while the menu is open: the menu takes Esc with `preventDefault`, and the palette's Stop already skips `[role=menu]`.
- **Results.** The menu waits for the item to finish, showing "…" on it. A returned string, or an error, shows as one line at the menu's foot until Esc or a click outside, as the palette shows them. Otherwise it closes.
- **Screen readers.** `role="menu"`, `role="menuitem"`, `role="separator"`, `aria-haspopup="menu"` and `aria-expanded` on a submenu item, `aria-disabled="true"` on a disabled one, which stays focusable so its reason (`aria-describedby`) is read. Focus moves item to item (roving `tabindex`), so the announced item is the focused one.
- **Touch.** A long-press of 500 ms on a chat row, a tab, a tool step or a pane's empty space opens the menu; moving more than 8 px, lifting or scrolling cancels it. Those targets get `-webkit-touch-callout: none`. **On message text a long-press stays the browser's,** because that is how text is selected on a phone; the message's existing ⋯ is the touch route. Chrome on Android fires `contextmenu` on long-press by itself, so the listener remembers the last `pointerdown`'s `pointerType` to apply the same rule. iOS Safari fires none, which is why the timer exists. Both are checked on real devices in CMB.
- **Never off-screen.** The menu opens at the pointer and flips left or up when it would cross the window's edge, with 8 px to spare. Taller than the window, it is clamped and scrolls. A submenu opens to the right of its item, or to the left when there is no room. One pure function, `place(anchor, size, window)`, does this, and is tested.

**What the browsers do (checked in CMB, 2026-12-20).** Run in headless Chrome 159 on macOS, driven through the DevTools protocol with its own throwaway profile; the protocol's key and touch events go through Chrome's own input path, so its contextmenu rules apply to them.

| Press | Chrome 159, macOS | What desk does |
|---|---|---|
| Shift+F10, keydown not prevented | keydown, keyup; **no contextmenu** | `context.open` opens the menu wherever `when` says yes; elsewhere the browser shows nothing |
| Shift+F10, keydown prevented | keydown, keyup | the same |
| Menu key, keydown not prevented | keydown, **contextmenu on keydown** (`button` −1), keyup | desk's listener sees it like a right-click: desk's menu on a marked target, the browser's elsewhere |
| Menu key, keydown prevented | keydown, keyup; no contextmenu | `context.open` took the press, so only desk's menu shows |
| Touch long-press (a 1 s tap gesture, touch emulated) | pointerdown (touch), **contextmenu as the press is held** (`pointerType` touch), pointerup; no click. About 650 ms in, **Chrome focuses the pressed element, then fires the contextmenu**: after desk's 500 ms timer opened the menu (focusin on the menu at +508 ms, on the row's link and the contextmenu at +652 ms) | On rows, tabs, steps and panes desk's timer opens the menu first; the contextmenu that follows is taken and puts the focus back into the menu, so Esc stays the menu's. Elsewhere the `pointerType` rule leaves Chrome's own menu |

- **Not run, read in Chromium's source:** on Windows and Linux, Chrome also turns Shift+F10 into a contextmenu on keydown, which `context.open`'s prevented keydown stops; on Windows it fires the menu key's on **keyup**, which a prevented keydown doesn't stop, so it arrives after `context.open` opened the menu. That is why a contextmenu is taken and ignored while the menu is open. Check both on a PC in G591.
- **Not checked:** Firefox and Safari on the desktop (no driver here without a new dependency or the owner's Safari settings), and real phones: iOS Safari's long-press (no contextmenu is expected, so the 500 ms timer opens the menu) and Chrome on Android's. Whether iOS still starts a text selection on a chat row's title under the menu is open too; `-webkit-touch-callout: none` removes only the callout. These stay for G591 and G593 on the owner's devices.
- **Scrolling cancels a long-press** only when the owner scrolls: a finger moving more than 8 px, or the browser taking the touch over to scroll (`pointercancel`). A scroll the page makes itself, such as a streaming chat's, doesn't, as for closing the menu.
- **A menu that opens under a resting mouse pointer,** as one opened with Shift+F10 often does: Chrome fires `pointerenter` on the item under the pointer, which hasn't moved. So the pointer focuses an item, or opens its submenu, only on a `pointermove` with movement; until then the first item keeps the focus, and Enter runs it.
- **After a long-press opens the menu,** that finger's own touchmoves don't close it, and the click it may fire as it lifts is stopped, so the row under it doesn't open its chat.

### 7. Look: minimal and clean

- **The same look as the ⋯ menus today:** `--surface`, a 1 px `--border`, 6 px radius, 4 px padding, items `4px 8px` at 13 px, hover and focus `--sunken`. Keys and reasons in `--muted`, right-aligned keys, reasons on a second line at 12 px. Width 180 to 320 px.
- **No icons,** no colours for danger items, no animation. Only "›" for a submenu.
- **Themes apply** through the same CSS variables. The CSS sits in `context/context.css`.

### 8. Safety

- **The menu is the owner's UI only.** Items come only from registered packages: code the owner installed and can turn off. Nothing in the event log, a tool result, a model reply, a peer chat or a page adds an item, a label or a target.
- **Labels are text.** A title is a string drawn as a React text node. Items have no `render`, so no contribution can put HTML or a component in the menu. Labels hold package words, never model text; even a chat's title isn't in a label.
- **Only trusted clicks open it** (`isTrusted`), so no script on the page can open it or pick an item for the owner.
- **Links are checked again** when the menu opens: only http and https become a link target, and the href is never shown.
- **Destructive items keep their confirmations.** Redact (message, step, title) opens the same reason and confirm step as its button. Archive has no confirm today and gets none, because Restore undoes it. Branch from here keeps its files form.
- **No new route.** Every item uses a route or command that exists, behind the same guard, or a pure layout step.

## As built (2026-12-20)

CMA to CMG are on main; CMH is this documentation. Everything in "The first items" is built. What differs from the text above, or goes past it:

- **Files.** The contributions are `panes/menu.ts`, `threads/menu.ts`, `branches/menu.ts`, `tangents/menu.ts`, `safety/redact-menu.ts`, `chat-menu.ts` and `tools-menu.ts`; the package is `context/{index,item,build,targets,place,keys,touch}.ts`, `menu.tsx` and `context.css`. Marks: `thread-row.tsx` (chat), `panes/shell.tsx` and `panes/row.tsx` (tab and pane; the row-head of the one-column list on a phone is a tab), `chat.tsx` (a `display: contents` `.msg-mark`) and `tools.tsx` (`.step-mark`). Other files touched beside those: `markdown.tsx`, `branches/actions.tsx`, `safety/redact.tsx`, `threads/sidebar.tsx`, `panes/keys.ts`, `panes/menu.css`. No core file (`slots.tsx`, `keys.ts`, `store.ts`, `hover-actions.tsx`, `src/types.ts`, the server) and no guard-rail file changed.
- **Signals.** `requestBranch(element, event, how)` and Redact's `addCard` registry replace the spec's `requestRedact(event, part)`: a mounted redaction card adds itself while it can redact, and the item opens the card drawn inside the right-clicked message or step, so a message shown in two tabs opens the right one. Threads' Redact title… and Under this chat go through `useMenuRequests` in `threads/menu.ts`.
- **Key beside an item.** Split ▸ Right, Minimize pane and Close tab are each two items: one runs the key's command and shows its key when the right-clicked tab is the pane's shown tab (or the pane the focused one), the other, `…-here`, does the same to the target itself and shows no key. After Shift+F10 or a long-press, which select nothing, the second shows, so a key never looks like it acts on a tab it won't.
- **Focus.** A right-click focuses the menu itself, and a key focuses its first item, as decision 6 says for keys. The open menu takes every key (`stopPropagation`), so no desk shortcut runs behind it.
- **More hidden or disabled cases than the tables list.** Rename… and Under this chat are hidden on a terminal tab and inside a side question's thread, and a tab of a branch acts on its chat. Redact title… is also hidden once the title is blanked. Redact message… is hidden when no redaction card is drawn for the message. Redact command… and Redact output… are disabled "The step hasn't finished." while running and "Open the steps to redact it." while the step's line is closed, as their buttons are drawn only then; both are hidden once redacted. Minimize pane is hidden under 700 px and on the only open pane. Split is also disabled under 700 px with the panes' narrow reason.
- **Ask on the side about the selection** shows only when the selection began inside the right-clicked message (the command reads the selection back and quotes the message where it starts) and that message has text the server accepts a quote of. Its key shows because the item names the command `tangents.selection`.
- **Copy.** Copy reads the message's `[data-copy]` element's `innerText` with the code blocks' language-and-Copy bars hidden for the read. Copy command is a shell step's `command`; Copy input is any other step's input, as indented JSON. A selection counts only if it was already there when the right button went down: some browsers select the word under the pointer on a right-click, and that is no selection.
- **Links.** Only an absolute http or https `href` is a link target. desk's own `#t-` links, such as a chat row's name, and relative links are not link targets, so the row gives only the chat's items (and a `#t-` in a reply is plain text).
- **Palette.** The five commands are titled "New chat on the right", "…on the left", "…above", "…below" and "New chat as a tab", ids `panes.new-right`, `-left`, `-above`, `-below`, `-tab`, with no key.
- **Touch.** `context.css` removes iOS's callout on chats, tabs, steps and panes; `panes/menu.css` puts it back on a message inside a pane, so a long-press there still selects text.
- **CMB's findings** are recorded in decision 6 ("What the browsers do"), with what was read in Chromium's source and what is not checked: Firefox, Safari, a PC keyboard, iOS and Android.
- **Tests.** `test/web/context-{targets,build,place,menu,keys,touch}.test.ts*`, `panes-menu{,-shell}.test.ts*`, `threads-menu.test.tsx`, `chat-menu.test.tsx`, `branches-menu.test.tsx`, `tangents-menu.test.tsx`, `redact-menu.test.tsx`. The spec's "Off" test is in `context-menu.test.tsx`.

## The desk invariants, checked

1. **The event log is the truth.** The menu writes no events itself. Rename, archive, branch, side questions, redaction and new chats go through their routes, which append as today.
2. **History is append-only.** Untouched; Redact is the existing redaction.
3. **The request builder is pure.** Untouched.
4. **One owner for reply state.** Untouched; the menu reads `running` from the store only.
5. **Nothing whose cost grows with history on the request path.** No server change. In the page, the menu reads the store only when it opens. There is one listener for the page, not one per row or message.
6. **Security.** No new route, no HTML from models or tools, no change to the guard.

## Golden paths (G580 to G594)

G560 to G577 are observational-memory.md's, so this spec takes G580 to G594. **The runnable, corrected steps are in `docs/uat/golden-path.md`, "v0.1 desk's own right-click menu";** this table is the design's first draft. Run each on a fresh `DESK_HOME` with `DESK_NO_OPEN=1` and the fake model, on a port other than 4141, never `~/.desk` or `~/.desk-dev`, in Chrome unless the flow names another browser.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G580 | A chat's menu | Rename chat A once. Right-click A in the sidebar. | The menu opens at the pointer: Open in a new pane; New chat ›; Download as Markdown; Rename…; Archive; Redact title…, in groups with separators. Esc closes it and focus returns to A's row. No console errors. |
| G581 | New chat to the right | With A open, right-click A, New chat › Right. | A new chat in A's folder opens in a new pane right of A's, composer focused, and appears in the sidebar. Its model is Settings' default. |
| G582 | Every place | From A's tab: New chat › Left, then Above, Below and As a tab. | Each opens beside A's pane on that side, or as a tab in A's pane. Each is in A's folder. |
| G583 | Under this chat | Right-click A, New chat › Under this chat. Send "hello". | The panel says New chat under "A", with A's folder, model and effort. The chat folds under A. |
| G584 | Copy a reply | Get a reply with **bold** and a list. Right-click it: Copy, then paste into the composer; then Copy as Markdown and paste. | Copy pastes plain text, no asterisks. Copy as Markdown pastes the reply's markdown exactly. Your own message's menu has Copy and no Copy as Markdown. |
| G585 | Branch from here | Right-click a reply, Branch from here. Then on a reply followed by a file change, the same. | The first opens the branch in this tab. The second shows the files form under the message, as the button does. |
| G586 | Ask on the side | Right-click a reply, Ask on the side about this. Then select words in it, right-click the selection. | The side panel opens with the reply quoted. The selection's menu starts with Copy and Ask on the side about the selection (Alt+Shift+/ beside it), then a separator and the message's items. |
| G587 | Redact keeps its confirm | Right-click a message, Redact message…. Cancel. Do it again and confirm. | The reason and confirm form opens under the message. Cancel changes nothing. Confirm blanks it everywhere, as the button does. |
| G588 | A tool step | Right-click a finished shell step; then a running one. | Copy command, Copy output, Redact command…, Redact output…; a step that wrote a file adds Download file after Copy output. On the running step Copy output is disabled with "The step hasn't finished." |
| G589 | Tabs and panes | Right-click a tab in a pane of two tabs: Split › Down. Right-click it again: Close tab. Minimize a pane; right-click the empty main area. | Right-clicking selected the tab. Split moved it to a new pane below. Close tab shows its key and closes it; the chat stays in the sidebar. The empty area offers New chat › and Restore minimized panes. |
| G590 | The browser's menu stays | Right-click: a misspelt word in the composer; the sidebar search; a terminal's screen; Settings; a message with Shift held. | Each shows the browser's menu (spellcheck suggestions in the composer), never desk's. |
| G591 | Keyboard | Tab to a sidebar row, press Shift+F10. Press Down, End, Home; type "a"; press Right on New chat, then Left; press Tab twice; press Esc. Start a reply, open the menu on a message, press Esc. | The menu opens under the row, first item focused. Keys move as listed; "a" reaches Archive; Right opens the submenu and Left closes it; Tab stays inside the menu. Esc closes it and the row has focus. The reply keeps running. On a PC keyboard, the menu key does what Shift+F10 does. |
| G592 | Screen reader | With VoiceOver, open a chat's menu on an ACP agent chat's message. Move through it. | VoiceOver says "menu", each item and its key, and "Ask on the side about this, dimmed", with its reason. |
| G593 | Edges and touch | Right-click near the window's bottom-right corner and open New chat ›. Then in a 400 px window, and on an iPhone and an Android phone, long-press a chat row, then a message's text. | The menu flips up and left, the submenu opens to the left, and nothing is cut off. On both phones the row's long-press opens desk's menu; the message's long-press selects text, as before. |
| G594 | Safety, and turned off | Script a reply holding `<b>hi</b>` and a `javascript:` link; right-click both. Then set `disabledPackages: ["context"]` and reload. | The reply's menu shows only desk's words; the `javascript:` text is no link and gets no link items. With `context` off, right-click shows the browser's menu everywhere, every ⋯ menu works, and the console has no errors. |

## Packages (CMA to CMH)

Each follows "Rules for every package" in `docs/spec/tonight.md`: one feature step per commit with green tests, tests offline, new CSS beside its module, no two packages editing the same file in one wave. Web tests go in `test/web/`, as the rest do.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| CMA: the slot and the menu | nothing | 1: `item.ts` (the types), `targets.ts` (decision 3's checks, marked elements, selection, link, `within`), `build.ts` (items for a target: groups, order, submenus, hidden, disabled, a throwing item left out, duplicates dropped), all pure. 2: `menu.tsx` and `context.css` (drawing, roles, results line), `place.ts`, the page's one `contextmenu` listener, the selection and link items; `context` in `builtinPackages` | new `src/web/packages/context/`; `src/web/packages/index.ts` (one line); `test/web/context-{targets,build,place,menu}.test.ts*` |
| CMB: keyboard, focus and touch | CMA | 1: `context.open` with Shift+F10 and ContextMenu, arrows, Home, End, typeahead, submenus, the focus trap and return, Esc. 2: long-press, `pointerType`, the touch-callout rule; the browser checks named in decision 6, written into this spec | `src/web/packages/context/{keys,touch}.ts`, `menu.tsx`; `test/web/context-keys.test.tsx`, `context-touch.test.ts` |
| CMC: panes | CMA | 1: `openAt` in `layout.ts`; the five `panes.new-*` commands. 2: marks on tabs and panes; right-click selects the tab; the items for chat, tab and pane targets; Alt+W listed first | `src/web/packages/panes/{layout.ts,keys.ts,shell.tsx}`, new `panes/menu.ts`; `test/web/panes-menu.test.ts*`, `layout` tests |
| CMD: threads | CMA | 1: marks on rows; Rename…, Archive / Restore, Redact title… (the row's confirm through a small signal); Under this chat and Rename on chat tabs (the sidebar's `under` request through the same signal) | `src/web/packages/threads/{thread-row,sidebar}.tsx`, `threads/index.ts`, new `threads/menu.ts`; `test/web/threads-menu.test.tsx` |
| CME: messages and tool steps | CMA | 1: the message mark in `chat.tsx`, Copy and Copy as Markdown; the step mark in `tools.tsx`, Copy command or input, Copy output | `src/web/packages/{chat,tools}.tsx`, new `packages/chat-menu.ts`, `packages/tools-menu.ts`; `test/web/chat-menu.test.tsx` |
| CMF: branches and side questions | CMA | 1: `requestBranch` and the branch items. 2: Ask on the side about this, and about the selection, with tangents' refusal | `src/web/packages/branches/{actions.tsx,index.ts}`, new `branches/menu.ts`; `src/web/packages/tangents/index.ts`, new `tangents/menu.ts`; tests beside the existing ones |
| CMG: redaction | CMA | 1: `requestRedact` and Redact message…, Redact command…, Redact output… | `src/web/packages/safety/redact.tsx`, new `safety/redact-menu.ts`; `test/web/redact-menu.test.tsx` |
| CMH: docs and UAT | all | 1: G580 to G594 into `docs/uat/golden-path.md`; the changes below in other specs; the CMB browser findings; `show-docs` (run after the merge, so the artifact shows the merged docs) | docs only (done) |

**Order.** Wave 1: CMA. Wave 2: CMB to CMG in parallel; no two own the same file. Under this chat (CMD) sits under panes' New chat (CMC) by id only, so the two are built apart and checked together in G583. Wave 3: CMH, then the UAT run. The menu is useful after CMA plus any one of CMC to CMG.

**Tests (offline):**
- Targets: each check in decision 3, in order; Shift, untrusted, text field, terminal, unmarked; the innermost target; `within` for a selection and a link; `javascript:` and `data:` links are no target.
- Build: group order and separators; unknown groups last; a submenu with nothing visible is gone; an orphan is hidden; a missing command hides its item; duplicates dropped; a throwing `disabled` drops one item only.
- Keys: the shown key is the first binding; none on another chat's row; Mac and other platforms' text and `aria-keyshortcuts`.
- Place: each corner, a menu taller than the window, a submenu with no room on the right.
- Menu: roles; Enter, Space, arrows, Home, End, typeahead, Right and Left on submenus, Tab wrapping; Esc closes one level and returns focus; Esc doesn't reach Stop; a returned string shows; Copy calls the clipboard before any `await`.
- Panes: `openAt` on each edge and `"middle"`, on a pane of one tab and of many, with nothing open; narrow disables the four edges.
- Each contribution: its items for its targets, their hidden and disabled cases, and that each calls the same route or command as its button.
- Off: with `context` removed from `builtinPackages`, no `contextmenu` is prevented and every other test passes.

## Needs the owner

**Nothing core and no guard rail.** No change to `src/types.ts`, `slots.tsx`, `keys.ts`, `store.ts`, `hover-actions.tsx`, the server, or any file `tonight.md` lists as a guard rail. No new dependency. One new UI package, `context`, which the owner can turn off with `disabledPackages`. The owner's calls are the open questions below.

## Changes this spec asks of other specs

Made in CMH (2026-12-20).

| Spec | Change |
|---|---|
| ui-packages.md | List `context.menu` as a package-defined slot, with its item type. |
| child-chats.md | Decision 2 gains a second way in: New chat › Under this chat. |
| terminal.md | Right-click on a terminal's screen stays the terminal's; desk's menu stops at `data-desk-terminal`. A terminal tab gets the tab menu. |
| docs/uat/golden-path.md | G580 to G594, in the new section "v0.1 desk's own right-click menu (packages CMA to CMH)". |

## Owner's decisions (2026-12-19)

- **Approved** ("yes for the right click menu"), with every open question taking its recommendation:
  - built right after v0.1;
  - desk's menu only on what desk marks; the browser's menu everywhere else;
  - a new chat in a direction uses Settings' default model, in the right-clicked chat's folder;
  - it is created at once, without the options panel first;
  - right-clicking a tab selects it;
  - the ⋯ menus stay.
- The label stays desk's "Branch from here".

## Open questions for the owner

1. **v0.1 or after?** Recommendation: **right after v0.1 is green,** first in the next batch. It is web-only and touches no core or guard rail, so it is cheap to add then, but it adds 15 flows to the v0.1 UAT if it goes in now. Say the word and it fits as a P1 in v0.1.
2. **Replace the browser's menu everywhere by default?** Recommendation: **no.** Only on what desk marks; elsewhere the browser's, and Shift+right-click always. A page can't offer spellcheck, Inspect or Translate itself, so "everywhere" would lose them in Settings and other pages. A later setting could widen it.
3. **New chat in a direction: which model?** Recommendation: **the right-clicked chat's folder, Settings' default model and effort,** as New thread does. Under this chat keeps the parent's, as child chats decided. The other choice copies the right-clicked chat's model and effort too.
4. **Made at once, or the options panel first?** Recommendation: **at once,** like New thread's main button, with the composer focused. The caret's panel stays for choosing.
5. **Right-click on a tab selects it?** Recommendation: **yes,** so the keys shown are true and the menu acts on what you see. VS Code leaves the selection alone instead.
6. **Keep the ⋯ menus?** Recommendation: **yes,** they are the visible route and the touch route. Later they can draw from the same slot, so the two lists never differ.

## Risks

1. **Browsers differ** on the menu key, Shift+F10 and long-press. CMB checked Chrome 159 on macOS and wrote what it found in decision 6. Firefox, Safari, Chrome on Windows and Linux, and the phones are still open, and G591 and G593 check them on the owner's devices.
2. **The owner may want the browser's menu more often than expected,** such as for Inspect while desk edits itself. Shift+right-click is always there, and the package turns off.
3. **Two places to keep in step:** the ⋯ menus and this one. Every item calls the same route, command or signal as its button, and the tests check that.
4. **Empty chats.** New chat made at once leaves an empty chat if the owner changes their mind, as New thread does today.

## Later

- Show keys in the palette too, with the same formatting.
- The ⋯ menus draw from `context.menu`, so there is one list per target.
- Settings → Menu: hide or reorder items, and widen the menu to unmarked places.
- More targets: a branch in the tree, a side-question chip, a file path in a tool step (Open in the editor), a model in the picker.
- Terminal items on a pane: Open terminal here.
- **Improve desk** (the owner, 2026-12-20, in issue #75; **not built**, and not part of CMA to CMH): an item that appears when right-clicking any part of desk's own UI, which starts a chat to change that part. It is self-editing with undo (M7, `docs/spec/m7.md`), scoped to the package under the cursor. It would be one more contribution to `context.menu`, from the package that owns self-editing, so it needs no change to this one. Open: today's marks name a kind of thing (`message`, `tab`) and not the package that drew it, so a mark would have to say which package it belongs to; which part of a nested mark counts (a message inside a pane inside the shell); what the new chat is told about the target; and whether the ⋯ menus offer it too.
