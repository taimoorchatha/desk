# UI packages: slots, sharing, and a replaceable shell

How anyone, a person or desk itself, adds a component to desk's UI and shares it, while the codebase stays small. It follows from the core tenet (docs/principles.md): desk has no fixed shape, and the features we ship are packages too.

The slot registry and error boundaries arrive in **M2, package N**. Loading packages from outside the repo, `desk.json` manifests and sharing arrive in **M8**.

## Three layers

```
core UI (small, rarely changes)
  shell host · slot registry · design kit · client store · error boundaries
        ▲  only through "@desk/ui": one typed, public API
packages (everything you see)
  chat view · thread list · tool timeline · diffs · your component
```

- **The core UI** knows how to load packages, render slots, keep the client store current, and contain failures. It knows nothing about chats, tools or any feature.
- **Every visible feature is a package,** ours included. If one of ours needs something private, the API is wrong and gets fixed.

## Slots

A slot is a named, typed place where packages contribute UI. A slot's definition says what props a contribution receives, and whether it takes one contribution (`single`, like the layout shell) or many (`many`, like panels).

**Core slots** (stable, versioned with the `@desk/ui` API):

| Slot | Kind | Props | For |
|---|---|---|---|
| `shell` | single | `{}` | the whole layout: draws regions and other slots |
| `panel` | many | `{}` | a sidebar or pane panel |
| `tab.label` | many, keyed by tab `kind` | `{ id, folder, name }` | the words on a pane tab, such as a terminal's title |
| `page` | many, keyed by `path` | `{ params }` | a full view at `#<path>` |
| `message.renderer` | many, keyed by event `type` | `{ event }` | how an event shows in a chat |
| `tool.renderer` | many, keyed by tool `name` | `{ started, ended }` | how a tool call shows in the timeline |
| `event.action` | many | `{ event, events }` | small actions under a message or a tool's output, such as Redact |
| `composer.action` | many | `{ thread }` | buttons beside the message box |
| `command` | many | `{}` | entries in the command palette |
| `keybinding` | many | `{}` | a key mapped to a command |
| `settings.section` | many | `{}` | a section in Settings; the contribution names `id` (for `#settings/<id>`), `title`, `group` (General, Models, Chats, Tools and safety, Data or Packages) and `guardRail: true` when it changes what a guard rail allows. Rows use `SettingRow` from `packages/settings/row.tsx` |
| `theme` | many | `{}` | a set of CSS tokens |
| `status` | many | `{}` | items in the status bar |

**Package-defined slots.** Any package may define new slots, named after itself (`board.card`, `ci.badge`), for other packages to fill. So there's no fixed limit on slots. Each slot keeps a clear owner and a typed contract.

```tsx
import { definePackage, Slot } from "@desk/ui";

export default definePackage({
  id: "board",
  defines: { "board.card": { kind: "many", keyedBy: "type" } }, // props typed in TS
  slots: {
    page: { path: "board", render: Board }, // Board renders <Slot name="board.card" key={card.type} props={{ card }} />
  },
});
```

**Slots packages define today.**

| Slot | Defined by | Kind | Contribution | For |
|---|---|---|---|---|
| `context.menu` | `context` | many, keyed by `on` (the kind of thing right-clicked: `chat`, `tab`, `pane`, `message`, `tool`, `selection` or `link`) | a `MenuItem` from `src/web/packages/context/item.ts`: `{on, id, title, group?, under?, submenu?, command?, run?, ask?, hidden?, disabled?}`, exactly one of `command`, `run` or `submenu` | an item in desk's own right-click menu (`docs/spec/context-menu.md`). Items are data, never UI: no `render`, so no package draws into the menu. `command` runs a command and shows its key. A package marks what it draws with `data-menu` attributes and contributes its items from its own files. With `context` off, the slot and every item sleep and the browser's menu returns |

**Placement belongs to the user.** Panes are a layout tree saved in config. Any panel or page can be placed in any pane: as a tab, a split, or floating.

**Not supported:** overriding arbitrary functions or components by name. That would turn internals into an API every refactor breaks, and it would let a package replace the guard. Slots plus a replaceable shell give the same reach safely.

## The `@desk/ui` API (what a package may import)

- **Registration:** `definePackage`, `Slot`, slot prop types.
- **Design kit:** Button, Panel, List, Card, Tabs, Menu, Dialog, Diff, Markdown, CodeView, Empty, Spinner. All of them are styled with CSS custom-property tokens, so a package looks native without its own design system.
- **Read-only store hooks:** `useThreads`, `useThread`, `useEvents(filter)`, `useLive`, `useStatus`.
- **Actions:** `sendMessage`, `stop`, `openPage`, `runCommand`, and `callRoute` for the package's own server routes (M8).

A lint rule enforces the boundary: a package imports from `@desk/ui` and its own files, nothing else from desk.

## Containing failure

- **Each contribution renders inside its own error boundary.** A throwing component shows "ci-status failed: …" in its slot, with a Retry button, and the rest of desk keeps working.
- **Repeated failures turn the package off,** reported in Settings → Loaded packages, and desk stays up.
- **Package CSS is scoped** with a class prefix (`.pkg-<id>`), so styles can't leak.

## Sharing (M8)

- **A package is a folder:** `desk.json` (id, version, desk API version, what it adds, which permissions it needs), plus `ui.tsx`, an optional `server.ts` (tools, routes, event types) and a `README.md`.
- **Installing:** `desk add <git url>` pins the package to an exact commit in `~/.desk/packages.lock`, runs no install scripts, and shows its permissions before anything loads.
- **Making one:** asking desk ("make me a CI panel") ends in a package desk writes, commits and loads. You keep it, undo it, or push it to share.

## Loading and trust

- **Bundling:** the server bundles each package's UI into an ES module with `Bun.build`. All packages share desk's one React through an import map.
- **Reloading:** a changed package's slots reload without reloading the page.
- **Trusted packages** (your own, and ones you've reviewed) run in the page, as browser extensions do.
- **Untrusted packages** run in a sandboxed iframe and talk to desk by message (the MCP Apps model). They're safe, but a little less seamless.

## Plugging in is pluggable (principle 2b)

The loader is itself built from packages. The core bootstrap does three things only:
1. reads `~/.desk/packages.lock`;
2. loads the packages listed there with the registered parts below;
3. falls back to the built-in defaults in safe mode.

Each of the parts below has a small interface and a default implementation shipped as a built-in package:

```ts
// Where packages come from.
type PackageSource = {
  id: string; // "folder", "git", "npm", "registry"
  matches(spec: string): boolean; // "github.com/x/y", "npm:x", "./my-pkg"
  resolve(spec: string): Promise<{ pin: string }>; // commit SHA, version + integrity
  fetch(pin: string, into: string): Promise<void>; // no install scripts, ever
};

// How a package's code runs.
type PackageRuntime = {
  id: string; // "page", "iframe", "subprocess", "wasm"
  loadUi?(pkg: LoadedPackage): Promise<UiHandle>;
  loadServer?(pkg: LoadedPackage, host: HostApi): Promise<ServerHandle>; // host calls are async messages
};

// Who may install what, and how permissions are shown and granted.
type TrustPolicy = {
  id: string;
  review(pkg: PackageManifest): Promise<{ runtime: string; granted: string[] } | { refused: string }>;
};
```

- **Slot kinds and extension-point kinds** register the same way. A package can add a new kind of place to plug into, such as "a dashboard widget" or "a CI provider", not just new contributions to existing ones.
- **Defaults:**
  - sources: `folder` and `git`, pinned to a commit;
  - runtimes: `page` for trusted packages, `iframe` and `subprocess` for untrusted ones;
  - trust policy: a prompt showing the manifest's permissions.
- **The guard rails.** Trust policies and runtimes decide isolation, so replacing them is a protected change that needs the owner's signed approval. A package can't install a more permissive policy for itself.
- **Order of loading.** Sources, runtimes and trust policies load before other packages. A broken one falls back to the defaults, with a notice, so desk always starts.

## Keeping the codebase manageable

- **The core UI stays small;** features live in packages, each in its own folder.
- **Same budgets everywhere:** no file over 500 lines, commits of at most 150 lines, packages included.
- **The `@desk/ui` API is versioned.** A breaking change bumps its major version, and a package states which versions it supports.
