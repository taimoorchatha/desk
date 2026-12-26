// The slot registry: named places in the UI that packages fill. The core only
// knows how to render a slot and contain a contribution that throws; what any
// slot shows comes from packages. See docs/spec/ui-packages.md.
import { Component, type ComponentType, type MouseEvent, type ReactNode, useSyncExternalStore } from "react";
import type { EventData, StoredEvent } from "../types.ts";
import type { Status } from "./app.tsx";
import type { Store } from "./store.ts";

// keyedBy names the field that picks a contribution, such as "type".
export type SlotDef = { kind: "single" | "many"; keyedBy?: string };

// A keyed slot's contribution names its key in the slot's keyedBy field,
// e.g. { type: "msg.user", render } for message.renderer. A command has
// nothing to render, only something to run.
export type Contribution = { render?: ComponentType<any>; [field: string]: unknown };

// A `command` contribution. With `slash`, the composer runs it for
// "/<slash> <args>" instead of sending the text; a returned string is shown
// there, and a thrown error keeps the text with the error's words. Run from a
// key or the palette, `thread` is the URL's thread, or "" when none is open.
// With `ask`, the palette asks for the args with that prompt before it runs.
// With `hint`, the composer shows what it returns for the args being typed
// in place of the title, such as what /compact 40% would condense.
export type CommandContext = { store: Store; thread: string };
export type Command = {
  id: string;
  title: string;
  slash?: string;
  ask?: string;
  hint?: (ctx: CommandContext, args: string) => string;
  run: (ctx: CommandContext, args: string) => Promise<string | void>;
};

// A `keybinding` contribution: keys such as "Mod+K" (Mod is Cmd on macOS, Ctrl
// elsewhere) run the command with that id. A key typed into a text field is
// left alone unless `inInputs`, and so is one whose `when` says no. `when` sees
// where the key was pressed, for a key that means one thing in one place only.
// On a Mac, Option+key types a character, so a text field keeps it unless
// `winsOnMac`: the key is matched by its place, and the press is taken so the
// character isn't typed. Inside a terminal every key is the program's, except
// Cmd on a Mac and a binding marked `inTerminals`.
export type Keybinding = { keys: string; command: string; inInputs?: boolean; winsOnMac?: boolean; inTerminals?: boolean; when?: (ctx: CommandContext, target: EventTarget | null) => boolean };

// A `theme` contribution: the CSS variables (each named with its "--") the
// page takes while the theme is chosen, one set for a light system and one for
// a dark one. A variable it leaves out keeps styles.css's value.
export type Theme = { id: string; title: string; tokens: { light: Record<string, string>; dark: Record<string, string> } };

export type DeskPackage = {
  id: string;
  defines?: Record<string, SlotDef>; // each named "<id>.<something>"
  slots?: Record<string, Contribution | Contribution[]>;
};

// Props of the core slots. `events` is the whole thread in display order, so a
// renderer can look at its neighbours; `store` lets it hold the composer.
// `index` answers the common lookups without scanning `events`; a renderer
// given none scans, so a shell that doesn't build one still works.
export type MessageRendererProps = { event: StoredEvent; events: StoredEvent[]; store: Store; index?: TimelineIndex };
// Built once per change of the thread. Each Map keeps the first match, as a scan would.
export type TimelineIndex = {
  position: Map<string, number>; // event id: where it is in `events`
  endedByCall: Map<string, StoredEvent>; // tool call id: its tool.ended
  endedByExecution: Map<string, StoredEvent>; // execution id: its execution.ended
  repliesByExecution: Map<string, StoredEvent[]>; // execution id: its msg.assistant events
  startedOpen: StoredEvent[]; // execution.started events whose execution hasn't ended
};
export type ToolRendererProps = { started: EventData["tool.started"]; ended?: EventData["tool.ended"] };
// Small actions under one event, such as a message or a tool's output: Redact.
export type EventActionProps = { event: StoredEvent; events: StoredEvent[] };
// Beside each composer's send hint, such as a model picker; disabled while running.
// `events` is the thread's log, in log order.
export type ComposerActionProps = { thread: string; running: boolean; events: StoredEvent[] };
// Beside a thread in the sidebar, such as a mark that messages wait there.
// thread.need, with the same props, draws what one thread needs from the owner
// on its pane tab, a minimized bar and a chat header's list of chats, so
// turning off the package that fills it takes that mark away everywhere.
export type ThreadMarkProps = { thread: string };
// Rows at the foot of the thread list, above Settings, such as Imported.
// onPick closes the list's drawer on a narrow screen.
export type ThreadsFooterProps = { store: Store; onPick: () => void };
// Above a chat's messages: what belongs to that chat, such as its switches.
export type ChatHeaderProps = { thread: string };
// At the top of a chat's messages, above its first: history the chat carries
// from elsewhere, such as an imported record it continues in place. It stays
// mounted while a long chat shows only its newest rows, drawing only when
// atStart; showStart moves the window to the chat's first rows, as a jump
// into that history needs.
export type ChatBeforeProps = { store: Store; thread: string; atStart: boolean; showStart: () => void };
// A panel names its kind: "threads" is the thread list, "chat" one thread's chat.
export type ThreadsPanelProps = {
  store: Store;
  active: string | null;
  defaultWorkspace: string;
  version: string;
  onThreadClick?: (thread: string, e: MouseEvent) => void; // lets a shell open a thread its own way
};
// The words on a pane tab of this kind, drawn inside the tab's button: a terminal's is its program's title.
export type TabTitleProps = { id: string; folder: string; name: string };
export type ChatPanelProps = { store: Store; thread: string; autoFocus?: boolean };
// Above the main area, such as a banner saying desk runs on the fake model.
// `page` is the page shown, if any; the status is null until it arrives.
export type StatusItemProps = { store: Store; status: Exclude<Status, "signed-out">; page: string | null };

const slotDefs = new Map<string, SlotDef>([
  ["shell", { kind: "single" }],
  ["panel", { kind: "many", keyedBy: "kind" }],
  ["tab.label", { kind: "many", keyedBy: "kind" }],
  ["command", { kind: "many" }],
  ["keybinding", { kind: "many" }],
  ["theme", { kind: "many" }],
  ["status", { kind: "many" }],
  ["composer.action", { kind: "many" }],
  ["thread.mark", { kind: "many" }],
  ["thread.need", { kind: "single" }],
  ["threads.footer", { kind: "many" }],
  ["chat.header", { kind: "many" }],
  ["chat.before", { kind: "many" }],
  ["settings.section", { kind: "many" }],
  ["message.renderer", { kind: "many", keyedBy: "type" }],
  ["event.action", { kind: "many" }],
  ["tool.renderer", { kind: "many", keyedBy: "name" }],
  ["page", { kind: "many", keyedBy: "path" }],
]);
const contributions = new Map<string, { packageId: string; contribution: Contribution }[]>();
const registered = new Set<string>();
// Every package that ever registered, so one turned off can be turned on again.
const definitions = new Map<string, DeskPackage>();
// Where each package registered. A package turned off and on again with
// putBack gets its contributions back in that place, not at the end of every list.
const rank = new Map<string, number>();
let nextRank = 0;
// Bumped on every register and unregister. A component that reads the registry
// (a Slot, the palette) subscribes, so a package turned on or off shows at once.
let registryVersion = 0;
const registryListeners = new Set<() => void>();

function registryChanged(): void {
  registryVersion++;
  for (const listener of registryListeners) listener();
}

function subscribeToRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

export function useRegistry(): number {
  const version = () => registryVersion;
  return useSyncExternalStore(subscribeToRegistry, version, version);
}

export function packageDefinition(id: string): DeskPackage | undefined {
  return definitions.get(id);
}
// The package that defined each package-defined slot; core slots aren't here.
const definedBy = new Map<string, string>();

export function definePackage(pkg: DeskPackage): DeskPackage {
  return pkg;
}

export function register(pkg: DeskPackage, keepPlace = false): void {
  if (registered.has(pkg.id)) throw new Error(`package ${pkg.id} is already registered`);
  // Each slot keeps one owner: a package names its slots after itself and
  // can't redefine one that exists, a core slot or another package's.
  for (const name of Object.keys(pkg.defines ?? {})) {
    if (!name.startsWith(`${pkg.id}.`)) throw new Error(`${pkg.id} may only define slots named ${pkg.id}.*, not ${name}`);
    if (slotDefs.has(name)) throw new Error(`${pkg.id} may not redefine the slot ${name}`);
  }
  registered.add(pkg.id);
  definitions.set(pkg.id, pkg);
  if (!keepPlace || !rank.has(pkg.id)) rank.set(pkg.id, nextRank++);
  for (const [name, def] of Object.entries(pkg.defines ?? {})) {
    slotDefs.set(name, def);
    definedBy.set(name, pkg.id);
  }
  for (const [name, given] of Object.entries(pkg.slots ?? {})) {
    const list = contributions.get(name) ?? [];
    for (const contribution of [given].flat()) list.push({ packageId: pkg.id, contribution });
    list.sort((a, b) => rank.get(a.packageId)! - rank.get(b.packageId)!);
    contributions.set(name, list);
  }
  registryChanged();
}

// What the packages that are on contribute to a slot, for code that uses
// contributions without rendering them, such as the composer's commands.
export function contributionsOf(name: string): Contribution[] {
  return (contributions.get(name) ?? []).map(({ contribution }) => contribution);
}

// The same, with the package each came from, for code that renders them one
// at a time inside its own Contained, such as Settings showing one section.
export function contributorsOf(name: string): { packageId: string; contribution: Contribution }[] {
  return [...(contributions.get(name) ?? [])];
}

// The registry answers what is on, so Settings never infers it from failures:
// a copy that failed on its id says nothing about the copy that runs.
export function registeredIds(): string[] {
  return [...registered];
}

// A package whose register throws is left out and listed here with why, so
// the rest of desk still loads and Settings can say what failed.
export const failedPackages: { id: string; error: string }[] = [];

// Turns a package back on where it was: see rank.
export function putBack(pkg: DeskPackage): void {
  register(pkg, true);
}

export function registerPackages(packages: DeskPackage[]): void {
  for (const pkg of packages) {
    // A hot reload in dev mode can leave a package's import undefined for a
    // moment; it must not stop the rest of the list from registering.
    if (!pkg) {
      failedPackages.push({ id: "(missing)", error: "A package in the list didn't load. Reload the page." });
      continue;
    }
    try {
      register(pkg);
    } catch (error) {
      failedPackages.push({ id: pkg.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

// Turns a package off: its contributions and the slots it defined go with it.
// One that isn't registered changes nothing.
export function unregister(id: string): void {
  if (!registered.delete(id)) return;
  for (const [name, list] of contributions) contributions.set(name, list.filter((each) => each.packageId !== id));
  // Only the slots it defined: a package named "chat" leaves the core's chat.header.
  for (const [name, owner] of definedBy) {
    if (owner !== id) continue;
    slotDefs.delete(name);
    definedBy.delete(name);
  }
  registryChanged();
}

type SlotProps = {
  name: string;
  props?: Record<string, unknown>;
  keyedBy?: string; // for a keyed slot: the key whose contributions render
  fallback?: ComponentType<any>; // rendered when nothing matches
};

export function Slot({ name, props = {}, keyedBy, fallback }: SlotProps) {
  useRegistry();
  const def = slotDefs.get(name);
  if (!def) throw new Error(`no slot named ${name}`);
  let matching = (contributions.get(name) ?? []).filter(({ contribution }) => contribution.render !== undefined);
  if (def.keyedBy) matching = matching.filter(({ contribution }) => contribution[def.keyedBy!] === keyedBy);
  // The newest contribution wins a single slot, so a package can replace a default.
  if (def.kind === "single") matching = matching.slice(-1);
  if (matching.length === 0 && fallback) matching = [{ packageId: "core", contribution: { render: fallback } }];

  return matching.map(({ packageId, contribution }, i) => {
    const Render = contribution.render!;
    return (
      <Contained key={`${packageId}:${i}`} packageId={packageId}>
        <Render {...props} />
      </Contained>
    );
  });
}

// Each contribution renders inside one of these, so a package that throws
// breaks only its own spot and the rest of desk keeps working.
type ContainedProps = { packageId: string; children: ReactNode };

export class Contained extends Component<ContainedProps, { error: Error | null }> {
  override state = { error: null as Error | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="slot-failed error">
        {this.props.packageId} failed: {error.message}{" "}
        <button onClick={() => this.setState({ error: null })}>Retry</button>
      </div>
    );
  }
}
