# Mobile: open panes as one scrolling list of rows

Status: **built, 2026-12-20** (packages MBA to MBF are on main; MBG, this documentation, with them). **Approved the same day, with the recommendations** (the owner: "sure looks good"). "As built" below lists what differs from the decisions; one question, Split in the List layout on a wide window, is open for the owner (question 7). The owner, the same day: "I think we will need to make sure the UI is also good for mobile experience. I think I like the idea of each pane is just a list of rows that can be expanded, and we can scroll. And maybe we can only maximize one." This answers issue #33 and its open questions. Built as packages MBA to MBG. **No core file and no guard-rail file changes,** and no new dependency.

**Read first:** `docs/principles.md` (1, 4), `CLAUDE.md` (invariants 5 and 6), `docs/spec/release-v0.1.md` (Z, panes and tabs), `docs/spec/isolation.md` ("The budget"), `docs/spec/context-menu.md` (decision 6, touch), `docs/spec/terminal.md` (TMN). On main: `src/web/packages/panes/{layout.ts,shell.tsx,minimized.tsx,keys.ts}`, `src/web/packages/threads/sidebar.css`, `src/web/hover-actions.css`, `src/web/styles.css`, `src/web/index.html`.

## What the owner gets

- **On a phone, every open chat and terminal is a row in one list.** Scroll it up and down. A row is one line: its title and its state.
- **Tap a row to expand it** in place: its messages and its composer, in a box of capped height. Tap the header again to fold it.
- **Maximize one row** to fill the screen. Only one at a time. "‹ All", or the phone's Back, returns to the list where you left it.
- **Nothing that needs you is ever hidden.** A row with an approval waiting says so, folded or not, and the list says when one is off screen.
- **Rotate or widen the window and the panes come back** as you left them. The list is a view of the same layout, not a second one.
- **A desktop can use it too:** Settings → Appearance → Layout.

## What existed before MBA to MBF (checked on main, 2026-12-20)

- **The layout is a tree** (`layout.ts`): a leaf holds tabs, a split holds two panes. A tab is `{kind: "chat", thread}` or `{kind: "terminal", id, folder}`, found by `itemKey`. A leaf can be minimized to a bar, and the bar shows "!" when a chat in it needs the owner (`minimized.tsx`).
- **Under 700 px the splits collapse** into one pane holding every tab (`collapsed()`, `useNarrow()` in `shell.tsx`). The other panes stay mounted but hidden, so drafts survive. The tree is saved untouched.
- **Under 640 px the sidebar becomes a drawer** under a top bar (`threads/sidebar.css`). Messages show a ⋯ instead of hover actions under 640 px or with `hover: none` (`hover-actions.css`). Tab × and the minimize button stay visible with `hover: none`.
- **The terminal** fills its tab under 640 px, and on a touch screen shows the key row (TMN, `touch-keys.tsx`).
- **No way to open the palette without a keyboard:** only Mod+K opens it.
- **The composer is 15 px.** iOS Safari zooms the page when a field under 16 px takes focus.
- **The viewport meta** is `width=device-width, initial-scale=1`: no `viewport-fit=cover`, so safe areas aren't reported.
- **In flight on other branches:** a sidebar hide/show toggle; the desk brand links home; a Settings redesign whose section list becomes a select on narrow screens. This spec builds on them and edits none of their files.

## Decisions

1. **When the list applies.** Recommendation: **below 700 px wide, the breakpoint where panes already collapse.** Not by touch alone: an iPad in landscape with a keyboard works well with panes. A setting, **Settings → Appearance → Layout: Automatic, Panes, List**, kept per browser in localStorage (`desk.layout.mode`), like the theme, because a phone and a laptop share one desk. Automatic is the default. "Panes" keeps today's collapse under 700 px; "List" uses the list at any width, centred at 760 px like the messages. A palette command, "Layout: list / panes", flips it.
2. **Rows come from the tree, in its order.** `rows(layout)` is every leaf's tabs in reading order (top-left to bottom-right, then tab order), the same order `collapsed()` uses. Minimized panes' tabs are rows too. A new chat opens where `openThread` puts it today, as a tab of the main pane, so its row appears there, expanded and scrolled into view.
3. **The tree changes only as today's narrow tabs change it.** Tapping or maximizing a row calls `selectThread`, as a tap on a tab does: it focuses that pane, selects the tab (so the URL follows the chat), and restores the pane if it was minimized. Closing a row is `closeThread`. Expanding and folding never touch the tree. So widening the window shows the same panes, splits and ratios, with the last row you used focused.
4. **List state is its own view state.** `{expanded: string[], maximized: string | null, seen: {[key]: string}}` by `itemKey`, in localStorage `desk.list`, pure functions in `panes/list.ts`. A key whose tab is gone is dropped. `Layout` gains no field.
5. **A folded row is one line, 44 px tall.** From left: the state glyph, the title, a muted snippet, then ⋯.
   - **States, as the minimized bar's, plus "new":** **needs you** "!" (an ask unanswered, or the last reply failed), **replying** "◐", **new** "●" (a reply ended since you last expanded or maximized the row; `seen` holds the last `execution.ended` id you saw), **quiet** (nothing). Needs you wins over replying, replying over new. The state is also words for screen readers.
   - **The snippet only when it helps:** for needs you, the ask ("Allow run_command?"); for new, the first line of the last reply, at most 80 characters. Otherwise none, so the list stays quiet.
   - **A terminal row** shows ">_ folder" or the program's title. Never a snippet: its bytes are never stored.
6. **Expanding shows the real chat, capped.** An expanded row mounts the same `panel` slot a pane shows, in a box `min(55svh, 520px)` tall, scrolled to the newest message. One view, no new "recent messages" renderer: the chat already renders long threads within its budget. A terminal expands the same way, with its key row.
7. **At most 3 rows expanded.** Expanding a fourth folds the one expanded longest ago. Each expanded row is a mounted chat; isolation's budget was measured with 6 panes, so 3 leaves room. (Open question 2.)
8. **Scrolling inside a row and the list.** The row's message box has its own scroll with `overscroll-behavior: contain`, so a flick through messages never moves the list. The cap of 55% of the screen means part of the list always shows; the row's header and a 12 px gutter outside the box always scroll the list.
9. **Maximize: exactly one row.** ⤢ on an expanded row's header, or "Maximize" in its ⋯. The row fills the screen; maximizing another replaces it.
   - **The way back:** "‹ All" at the top left (`aria-label="Back to the list"`), and the phone's Back. Maximize pushes a history entry; Back pops it. Not Esc, which stops a reply.
   - **The others stay as they were.** Expanded rows stay mounted but hidden, as narrow panes are today, so drafts and scroll survive. The list's scroll position comes back.
   - **The header** shows the title, state, Stop while replying, and "! N other need you" when another row needs you; tapping it goes back to the list, scrolled to that row.
10. **The keyboard on a phone.** On a touch screen (`pointer: coarse`), focusing an expanded row's composer maximizes the row, so only the maximized view has to share the screen with the keyboard. (Open question 3.)
    - **Height from the visual viewport.** A small `panes/viewport.ts` sets `--vv-height` from `visualViewport` on resize and scroll; the maximized row uses it, so the composer sits just above the keyboard on iOS Safari, which doesn't resize the page. The viewport meta gains `viewport-fit=cover, interactive-widget=resizes-content` (Chrome on Android then resizes the page itself).
    - **Safe areas.** The top bar and the maximized header pad by `env(safe-area-inset-top)`; the composer and the terminal's key row by `env(safe-area-inset-bottom)`.
    - **16 px fields on coarse pointers,** so iOS never zooms on focus.
11. **The sidebar on a phone.** The drawer breakpoint moves from 640 to 700 px, so the list and the drawer arrive together. The top bar holds the desk brand (home), the drawer toggle, and a new **Commands** button. Picking a chat in the drawer opens its row expanded, scrolls to it and closes the drawer. The in-flight hide toggle has nothing to do here and is hidden.
12. **The command palette on a phone.** The Commands button opens it; the dialog spans the width at the top, the input focused. Every pane command still works; Split and Move are disabled with "The window is too narrow for panes side by side", as context-menu.md already says.
13. **The menu: long-press and ⋯.** Each row header carries the tab mark (`data-menu="tab" data-tab data-leaf`), so context-menu.md's 500 ms long-press opens the tab's items. Each row also has a visible ⋯ (the touch route): Maximize, Fold or Expand, Close. Long-press on message text stays the browser's, as decided there.
14. **Approval cards.** Unchanged inside a chat. A folded row that needs you shows "!" and the ask as its snippet. When any row needing you is off screen, a chip at the top of the list, "! 2 need you", scrolls to the first. An ask never expands or maximizes a row on its own: the list must not jump under your thumb.
15. **The terminal.** As terminal.md decided: fills its box at 12 px, with the touch key row. A folded terminal row mounts nothing; reopening reattaches and replays its ring, as switching tabs does today.
16. **Settings and other pages** aren't rows: they are pages, shown full width. The Settings redesign's select covers narrow screens; G601 checks it at 375 px.
17. **Desktop keys in the List layout.** `panes.minimize` (Ctrl+M) folds the focused row; `panes.restore-all` expands nothing and restores minimized panes as before. One new command, `panes.maximize`, "Maximize or restore row", with no default key.

## Performance

- **A folded row mounts no chat and no terminal.** It reads three things through its own thread's subscription: the label (`useTabLabel`), `running` (`useRunning`), and a state-and-snippet string.
- **That string is computed when the thread's event count changes, never on live text.** Today's `barState` scans the thread's events on every notify; the row caches on the events array, so a streaming reply costs a folded row nothing. While replying, the snippet is the word, not the live text.
- **The page budget** (isolation.md) holds with 3 expanded rows streaming: 0 renders of any folded row from another thread, folded rows' own renders only on their event count, input latency ≤ 20 / 33 ms, scrolling the list at ≥ 55 fps with 30 rows.
- **Invariant 5.** No server change. Every open tab is already subscribed by `showingChats`, as today; the list adds no request and nothing that grows with history on the request path.
- **`shell.tsx` is 488 lines.** The list area, its rows and the mode hook go in new files; `shell.tsx` gains a few lines to pick the area, and stays under 500.

## Accessibility

- **Each row is a disclosure:** the header is a `<button aria-expanded aria-controls>` holding the title and state words; the box is a `region` labelled by the title. ⤢ and ⋯ are buttons with labels ("Maximize <title>", "Menu for <title>").
- **Focus order:** header, ⋯, then (expanded) messages and composer, then the next row. Maximizing moves focus to the composer; "‹ All" returns it to that row's header.
- **The maximized row** is a region labelled by its title, with the rest of the page `inert`, so a screen reader can't wander behind it.
- **Targets are at least 44 px.** No animation under `prefers-reduced-motion`.

## The desk invariants, checked

1 to 4: untouched; no events, no server, no reply state. 5: see Performance. 6: no route, no guard change, no model output as HTML. `index.html` changes only its viewport meta, not its CSP.

## Packages (MBA to MBG)

Each follows "Rules for every package" in `docs/spec/tonight.md`: one feature step per commit with green tests, tests offline in `test/web/`, CSS beside its module.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| MBA: list state | nothing | 1: `list.ts`, pure: `rows`, expand (the cap of 3), fold, maximize, `seen`, drop gone keys, load and save | new `src/web/packages/panes/list.ts`; `test/web/panes-list.test.ts` |
| MBB: the list and folded rows | MBA | 1: `mode.ts` (Automatic, Panes, List, and the 700 px query); `shell.tsx` picks the area. 2: `list-area.tsx`, `row.tsx`: folded rows, state and snippet cached by event count, ⋯, tab marks, the needs-you chip | new `panes/{mode.ts,list-area.tsx,row.tsx,list.css}`, `panes/shell.tsx`, `panes/minimized.tsx` (export the state); `test/web/panes-row.test.tsx` |
| MBC: expanded rows | MBB | 1: the capped box, the panel slot, scroll to newest, contained scroll, folding the oldest | `panes/row.tsx`, `list.css`; `test/web/panes-row.test.tsx` |
| MBD: maximize and the keyboard | MBC | 1: maximize, "‹ All", history entry, others hidden, focus and `inert`. 2: `viewport.ts`, safe areas, viewport meta, 16 px fields, composer focus maximizes on coarse pointers | `panes/{list-area.tsx,viewport.ts}`, `list.css`, `src/web/index.html` (meta only), `src/web/styles.css` (one rule); `test/web/panes-maximize.test.tsx` |
| MBE: the top bar | MBB | 1: drawer at 700 px; the Commands button, which runs the `palette.open` command by id; a drawer pick opens and scrolls to its row | `threads/sidebar.css`, `threads/sidebar.tsx`, `src/web/styles.css` (the 640 rule); new `test/web/sidebar-drawer.test.tsx` |
| MBF: the setting and keys | MBB | 1: Appearance's Layout choice; "Layout: list / panes"; `panes.maximize`; Ctrl+M folds in the list | `settings/appearance.tsx`, `panes/keys.ts`; `test/web/panes-keys.test.ts`, `settings.test.tsx` |
| MBG: docs and UAT | all | 1: G595 to G602 into `docs/uat/golden-path.md`; the changes below; `show-docs` | docs only |

**Order.** MBA, then MBB, then MBC to MBF in parallel (MBC then MBD share `row.tsx` and go in order), then MBG. MBE waits for the sidebar toggle branch to merge, since both edit `sidebar.css`.

**Tests (offline):**
- `rows` order over splits, tabs and minimized panes; expanding a fourth folds the oldest; one maximized; a closed tab's key leaves `expanded`, `maximized` and `seen`.
- Round trip: a layout with splits, ratios and a minimized pane, put through expand, fold and maximize, comes back equal; tapping a row equals `selectThread`.
- A folded row renders no panel; 200 `live.text` frames in its thread render it 0 times; a new `execution.ended` shows "●" until the row is expanded.
- Needs you wins over replying; the chip counts rows off screen only; an ask expands nothing.
- Maximize pushes one history entry and Back pops it; "‹ All" returns focus to the header; the rest is `inert`.
- `aria-expanded` follows the row; every button has a label.
- Mode: Automatic follows the query; Panes keeps `collapsed()`; List applies at 1400 px.

## Golden paths (G595 to G602)

G580 to G594 are context-menu.md's, so this spec takes G595 to G602. **The corrected flows, as built, are in `docs/uat/golden-path.md`; this table is the spec as approved** (G595 had four one-line rows, G597 flicked a row the fourth expansion had folded, and G596 needs the real model for its approval). Fresh `DESK_HOME`, `DESK_NO_OPEN=1`, the fake model, a port other than 4141. Chrome's device mode at 390 × 844 unless the flow names a phone; G598 and G599 also on a real iPhone and Android phone over Tailscale Serve.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G595 | The list | At 1200 px, split A and B, tab C beside B, minimize B's pane, open a terminal. Narrow to 390 px. | Four rows in reading order, each one line. No splits, no tab strip. Widen again: the same panes, ratios and minimized bar. |
| G596 | States | Ask A for a long reply and fold it; in B trigger an approval; let C finish while folded. | A shows ◐ "replying", B "!" with the ask, C "●" and its first line. Expanding C clears its ●. |
| G597 | Expand and scroll | Expand A, B and C, then D. Flick inside A's messages, then on A's header. | D's expanding folds A. A flick in the messages scrolls them only; on the header it scrolls the list. |
| G598 | Maximize and keyboard | Maximize B. Tap its composer and type. Press the phone's Back. | B fills the screen; the composer sits right above the keyboard, nothing zooms, nothing hides under the notch or home bar. Back returns to the list at the same place, B as it was. |
| G599 | Never hidden | Maximize A. Have B ask for approval. Then go back with the list scrolled so B is off screen. | A's header shows "! 1 other needs you"; tapping it shows the list at B. The "! 1 need you" chip shows while B is off screen. |
| G600 | Phone menus | Long-press a row header, then a message's text. Tap Commands and run "New terminal". | The tab's menu (Split items disabled with the reason); text selection on the message. The palette opens; the terminal opens as a new row, expanded, with its key row. |
| G601 | Drawer and Settings | At 680 px open the drawer and pick D. Open Settings at 375 px. | The drawer shows at 680 px; D's row opens expanded and in view. Settings' sections are a select; nothing overflows. |
| G602 | Desktop opt-in | At 1400 px choose Layout: List. Ctrl+M on the focused row; run "Maximize or restore row" twice. | The list, 760 px wide. Ctrl+M folds; the command maximizes and restores. Choose Automatic: panes return. |

## As built (MBA to MBF, merged 2026-12-20)

Everything in "Decisions" is built except what follows. Where this list and a decision disagree, this list is what the code does, and `docs/uat/golden-path.md` (G595 to G602) is written from it. The tables above this section keep the spec as it was approved.

**Not as decided**
- **The first row is expanded.** The first time the list shows, the focused tab's row is expanded unless a saved list already expands some (`initialList`). A tab that becomes the focused one by any route (a tap, a sidebar pick, a new chat) expands and scrolls into view, not only a new chat (decision 2). So G595 has one expanded row, not four folded ones.
- **No 12 px gutter** (decision 8). The list scrolls from a row's header, the 12 px margins at its sides and the 6 px gap between rows. The message box and a terminal's viewport keep `overscroll-behavior: contain`.
- **The needs-you chip** says "! 1 needs you" or "! N need you" (the spec's singular was "need"). It floats over the list, and is not shown while a row is maximized: the maximized header says it instead.
- **The maximized header** says "! 1 other needs you" or "! N others need you" (the spec: "! N other need you").
- **The banners stay visible over a maximized row** (decision 9, "the rest of the page `inert`"). The core's banners (unsandboxed, guard rails loosened, the pool's strain) sit in the page's chat area above the list. Principle 6 says a loosened guard rail is never out of sight, so the area, not the row, is fixed to the visible viewport (`--vv-top`, `--vv-height`; `viewport.ts` sets the top as well as the height, which decision 10 didn't name), and the banners are the one thing on the page that is not made inert, so a banner's link still works. Everything else is inert while a row is maximized.
- **Needs you also covers** a failed last reply (snippet "The reply failed") and an ask from a chat started under the row's chat, however deep (snippet "<title> asks: Allow run_command?"), because the row's chat draws that ask's card, and a folded row must not hide it. The ask's own snippet is "Allow <tool>?".
- **A row's "new" ●** is recorded only after the row first shows, so opening the list marks no old reply new. The snippet is the first 80 characters of the reply's first line, as written: Markdown marks are not stripped.
- **Maximize.** ⤢ shows on an expanded row only; a folded row maximizes through its ⋯. The ⋯ lists Maximize (Restore while maximized), Fold or Expand (not while maximized) and Close; Close on a running terminal asks "End? Yes, No" in place of the ⋯, as a tab's × does. A fourth expansion never folds the maximized row (`expand` skips it). A reload keeps a maximized row only in the browser tab whose history entry marks it. Closing the maximized row clears the mark in place, so Back never reopens it. A chat the branch switcher or /fork shows in the same tab stays maximized.
- **Focus maximizes only from the composer.** On `pointer: coarse`, focusing an expanded row's message box maximizes it (decision 10); focusing anything else in the row, or any focus with a mouse, does not.
- **The top bar and drawer.** The Commands button shows only while the `palette.open` command exists. Below 700 px Mod+B and its palette item open the drawer, and the closed drawer's Threads button carries a dot, and a label, when a chat needs you or one under another has finished (not in the spec). A drawer pick opens its row by activating the row's header, then scrolls it wholly into view once it has grown.
- **Settings.** The Layout choice shows only while the panes package is on, since without it the choice would change nothing. Alt+M folds the focused row beside Ctrl+M, as it minimizes a pane. "Layout: list / panes" flips what shows now, so with Automatic it picks the one that isn't showing, and saves that as the mode.
- **Not measured.** The page budget in "Performance" (3 expanded rows streaming; the list at 55 fps with 30 rows; input latency) has no standing bench; there is no list bench in `test/bench/`. The tests show that 200 `live.text` frames render a folded row 0 times and that a row's summary is worked out again only when its thread gains an event. No run of G595 to G602 is recorded in `docs/uat/runs.md` yet, and G598 and G599 still need a real iPhone and Android phone.

**Open for the owner**
- **Split in the List layout on a wide window** (question 7 below).

## Needs the owner

**No core file and no guard rail.** No change to `src/types.ts`, the store, the server, or any file `tonight.md` lists as a guard rail. `index.html` changes only its viewport meta, not its CSP. No new dependency. The list is part of the `panes` package and goes when it does; Layout: Panes turns it off.

## Changes this spec asks of other specs

| Spec | Change |
|---|---|
| release-v0.1.md (Z) | "Narrow screens" points here: under 700 px the list replaces the collapsed tabs unless Layout is Panes. **Done in MBG.** |
| context-menu.md | Row headers carry the tab mark; Split's disabled reason covers the list. **Done in MBG.** |
| docs/uat/golden-path.md | G595 to G602, in a new section "Mobile (packages MBA to MBG)", corrected to what was built; G32 and G274 now say what a phone shows. **Done in MBG.** |
| issue #33 | Closed by this spec's packages; its questions answered in the open questions below. **Not done: MBG touches no GitHub; the owner or the orchestrator closes it.** |

## Open questions for the owner

Questions 1 to 6: the recommendations were approved and built. Question 7 is new, from the build.

1. **Which rows: only open tabs, or recent chats too?** (#33's first question.) Recommendation: **only open tabs and terminals.** The drawer is the place for every chat; mixing them makes the list long and its order unclear.
2. **How many rows expanded at once?** Recommendation: **3,** the oldest folding. One (an accordion) is simpler but makes comparing two chats impossible; more costs memory on a phone.
3. **Does typing on a phone maximize the row?** Recommendation: **yes, on touch screens only.** An inline composer with the keyboard up leaves about two lines of messages; maximizing gives the whole screen and one place to get the keyboard right.
4. **Replace the narrow layout or be a toggle?** (#33's third question.) Recommendation: **replace it by default (Automatic), with Panes and List in Settings.** Today's single-pane tabs are what the owner found lacking on a phone.
5. **The snippet.** Recommendation: **only for needs you and new,** as decision 5. The other choice, always the last message, is busier and changes as you scroll past.
6. **Maximize for desktop panes too?** Recommendation: **later, as its own small spec.** In the List layout on a desktop it already works.
7. **Split in the List layout on a wide window.** Split's disabled reason, and the four sides of New chat, follow the window's width alone (`shell.narrow()`, under 700 px). With Layout: List on a wide window, the panes are not shown but Split is enabled, and a split changes only the saved panes, so a pick appears to do nothing (a row's menu on a phone is disabled with "The window is too narrow for panes side by side"). With Layout: Panes on a narrow window the reason is true. Recommendation: **disable these items whenever the list shows,** whatever the width, with the reason "The list shows no panes side by side" for List and "too narrow" for a narrow window; it is one `narrow` check in `panes/keys.ts` and `menu.ts`, and the choice is the owner's because the other way, leaving Split enabled, lets a desktop user arrange panes for the day Layout goes back to Panes.

## Later

- Reorder rows by dragging, and pinning a row to the top.
- Swipe a row to fold or close it.
- Maximize a pane in the desktop layout.
- A tablet default (List under 1024 px on touch), if the owner finds panes cramped there.
