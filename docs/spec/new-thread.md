# New thread: one click, a dropdown, and default settings

Status: **merged 2026-12-16** (main 4c1fd36), with Chrome UAT on a fake-model desk: one click starts in the Settings folder, the caret panel, Save with a version, Restore. Planned the same day at the owner's request. Built as the `nt` wave (NA, NB, NC), pulled forward from tonight.md: it takes ER's defaults half and EL commit 4. ER keeps the rest (disabled tools and packages), on the same file.

The owner's words: "new thread by default should open the default directory, and then there should be a dropdown on the new thread button to let it specify the working directory, as well as specify the model and effort. and we will need a robust settings on default models and efforts."

## What the owner sees

- **New thread** starts a thread at once, in the default folder, with the default model and effort. No form.
- **The caret beside it** (a split button) opens a small panel:
  - **Folder:** the default first, then up to 8 recent folders, and a field to type any path.
  - **Model:** every listed model; the default is selected.
  - **Effort:** only the levels that model takes; hidden if it takes none. Picking a model sets effort to that model's default.
  - **Start**, and Esc or a click outside to close. Enter in the panel starts.
- **Settings, "New threads" section:** default model, default effort, an effort per model (optional, "same as default" when unset), default folder, default title and system prompt. Save. A list of earlier versions with Restore. A broken file shows its problem and the built-in defaults.
- **Changing a thread's model or effort** in its pickers changes that thread only. New threads follow Settings, not the last thread touched. (This replaces Y's "last choice" in localStorage, which is deleted.)

## The file: `~/.desk/settings.json`

```
{ "defaults": { "model"?: string, "effort"?: Effort, "efforts"?: { [modelId]: Effort },
                "workspace"?: string, "title"?: string, "system"?: string } }
```
- Every field is optional; no file means today's behaviour (config.ts's literals). config.ts isn't edited (O4).
- zod at the boundary. Unknown keys are kept on write, so ER can add `disabledTools` and `disabledPackages` later.
- A broken file gives the built-in defaults plus a `problem` string. It never throws.
- `writeSettings` copies the current file to `~/.desk/history/settings/<ISO stamp>.json` first (keeps the last 50), then writes a temp file and renames it, mode 0600.
- `~/.desk` is hidden from sandboxed commands, so only the owner, through the browser, can change it. A model can't (principles section 6).

**A model's effort** is `efforts[model] ?? effort`. If the model doesn't take that level, the server uses `high` when the model takes `high`, and otherwise sends no effort.

## Routes (`src/http/settings.ts`, one spread line in routes.ts)
- `GET /api/settings` gives `{effective, file, problem, versions}`. `effective.defaults` has every field filled.
- `PUT /api/settings {settings}` validates, writes a version first, and answers with the new GET body.
- `POST /api/settings/restore {stamp}` restores that version (after saving the current one as a version).
- `postThread` reads the effective defaults on each call; a body's `workspace`, `model` and `effort` still win. The model fallback in `usableDefaultModel` stays, applied to the effective default.
- The key from credentials.json never appears in any of these responses.

## Packages (built in parallel; no two own the same file)

| Key | Commits | Owns |
|---|---|---|
| NA | 1: `src/settings/file.ts` (read, write, versions, restore, effort per model). 2: `src/http/settings.ts` routes and `postThread` on effective defaults | new `src/settings/file.ts`, new `src/http/settings.ts`, `src/http/routes.ts`; new `test/settings/file.test.ts`, new `test/http/settings.test.ts` |
| NB | 1: the split button and panel, recent folders (`desk.recentFolders` in localStorage, last 8, added on each start). 2: delete `lastChoice`/`rememberChoice` and their uses | `src/web/packages/threads/new-thread.tsx`, new `src/web/packages/threads/new-thread.css`, `src/web/models.ts`, `src/web/packages/pickers.tsx`; new `test/web/new-thread.test.tsx`, existing tests of the deleted functions |
| NC | 1: move `packages/settings.tsx` to `packages/settings/index.tsx` (a pure move; EM commit 1's move, which EM then skips). 2: the "New threads" section in `packages/settings/defaults.tsx` | new `src/web/packages/settings/*`, `src/web/packages/index.ts`, `test/web/settings.test.tsx`, `test/web/peers-settings.test.tsx` (import path only) |

NB and NC each fetch `/api/settings` themselves against the contract above; neither imports the other.

**Cherry-pick order:** NA, NC, NB.

**Tests:**
- No file gives today's `thread.created`. A file's model, effort and folder land on new threads only.
- An effort per model wins over the default effort; a level the model doesn't take falls back to `high`.
- A broken file reports its problem and desk still serves. Save writes a version first; Restore brings it back.
- One click on New thread posts no workspace, model or effort. The panel posts the chosen three; Effort hides for a model with no levels.
- The thread pickers no longer change what new threads start with.

## Later (not in this wave)
- Defaults per folder (a different model for one repo).
- Folder completion from the server while typing.
- Placement (local or remote) in the same panel, from the placement spec.

## As built
- **Effort the model doesn't take:** `thread.created.effort` is required and the request builder always sends it, so "send no effort" isn't possible without a core change. The server keeps the wanted level when the model takes neither it nor `high`, or when the model list is unknown.
- **PUT merges at the top level:** keys the body leaves out (a later `disabledTools`) are kept; `defaults` is replaced whole, so a field can be cleared.
- **Restore** checks the stamp against the saved versions, so a path like `../credentials` is refused (404).
- **A custom default title** still auto-titles from the first message.
- **Tests never read `~/.desk/settings.json`:** every test desk gets its own settings file (`test/http/server.ts`).
- **Not checked at Save:** a default folder that doesn't exist. One click then shows the server's "not an existing folder" message. Checking it at Save is a follow-up.
- **UAT fixes:** long folder paths overflowed the panel (a grid column sized to the longest path); Save gave no sign it worked (now "Saved. New threads start with these.").
- **For tonight.md:** EM's move of `packages/settings.tsx` to `packages/settings/index.tsx` is done (EM skips commit 1's move); ER's defaults half is done (ER keeps `disabledTools` and `disabledPackages`, on the same file and routes); EL commit 4 (one-click new thread) is replaced by NB.
