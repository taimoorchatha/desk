// The ✕ on a warning banner (issue #105): hiding keeps a mark in the status bar,
// a click on the mark brings the banner back, and the hide holds only for the
// state it was made in.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { FakeModelBanner } from "../../src/web/packages/connect.tsx";
import { refreshModels } from "../../src/web/models.ts";
import { LoosenedBadge } from "../../src/web/packages/guard-rails/badge.tsx";
import { reloadGuardRails } from "../../src/web/packages/guard-rails/state.ts";
import { NetworkBadge } from "../../src/web/packages/safety/approvals.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { HideableBanner, hideWarning, isHidden, showWarning, UnsandboxedBanner, WarningMarks } from "../../src/web/warnings.tsx";
import { installDom } from "./dom.ts";
import { event } from "./yolo-mount.tsx";

const realFetch = globalThis.fetch;
// What desk answers: the guard rails with the ids loosened, which run this is, the models.
const desk = { loosened: [] as string[], run: 1, models: [] as unknown[] };
let kept: Map<string, string>;

beforeEach(() => {
  desk.loosened = [];
  desk.run = 1;
  desk.models = [];
  kept = new Map();
  const localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) };
  Object.assign(globalThis, { localStorage, location: { hash: "#chat" } });
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/models") return Response.json(desk.models);
    const rails = desk.loosened.map((id) => ({ id, title: `${id} rail`, state: "loosened" }));
    return Response.json({ rails, versions: [], startedAt: desk.run });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).location;
});

const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(root: any, match: (props: any) => boolean): any {
  if (root.nodeType === 1 && match(propsOf(root) ?? {})) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}

async function mount(node: ReactNode, store = createStore()) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const render = (next: ReactNode) => act(async () => root.render(<StoreContext.Provider value={store}>{next}</StoreContext.Provider>));
  await render(node);
  const press = (label: string) => act(async () => propsOf(find(dom.container, (props) => props["aria-label"] === label)).onClick());
  const has = (label: string) => find(dom.container, (props) => props["aria-label"] === label) !== null;
  return {
    store,
    render,
    press,
    has,
    text: () => dom.container.textContent as string,
    async unmount() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}

const HIDE = "Hide this warning";

function WarningBox({ warning }: { warning: string }) {
  return (
    <HideableBanner warning={warning} state="s1" mark="Box">
      a box
    </HideableBanner>
  );
}

test("a hide holds for its warning and its state only", () => {
  hideWarning("w-key", "state A");
  expect(isHidden("w-key", "state A")).toBe(true);
  expect(isHidden("w-key", "state B")).toBe(false);
  expect(isHidden("another", "state A")).toBe(false);
  showWarning("w-key");
  expect(isHidden("w-key", "state A")).toBe(false);
});

test("the hide is kept in the browser, under the warning", () => {
  hideWarning("w-kept", "s1");
  hideWarning("w-kept", "s2");
  expect(JSON.parse(kept.get("desk.hiddenWarnings")!)["w-kept"]).toBe("s2");
  showWarning("w-kept");
  expect(JSON.parse(kept.get("desk.hiddenWarnings")!)["w-kept"]).toBeUndefined();
});

test("guard rails: hide leaves a mark, the mark brings the banner back, and another loosened rail shows it again", async () => {
  desk.loosened = ["network"];
  const badge = <LoosenedBadge store={createStore()} status={null} page={null} />;
  const ui = await mount(
    <>
      {badge}
      <WarningMarks />
    </>,
  );
  await act(async () => reloadGuardRails());
  expect(ui.text()).toContain("Guard rails loosened: 1. See which");
  expect(ui.has("Show warning: Guard rails loosened: 1")).toBe(false);

  await ui.press(HIDE);
  expect(ui.text()).not.toContain("See which");
  expect(ui.text()).toBe("Guard rails loosened: 1");
  expect(ui.has("Show warning: Guard rails loosened: 1")).toBe(true);

  await ui.press("Show warning: Guard rails loosened: 1");
  expect(ui.text()).toContain("See which");
  expect(ui.has("Show warning: Guard rails loosened: 1")).toBe(false);

  await ui.press(HIDE);
  desk.loosened = ["network", "peers"];
  await act(async () => reloadGuardRails());
  expect(ui.text()).toContain("Guard rails loosened: 2. See which");
  expect(ui.has("Show warning: Guard rails loosened: 2")).toBe(false);
  await ui.unmount();
  showWarning("guard-rails");
  desk.loosened = [];
  await reloadGuardRails();
});

test("unsandboxed: a restart is another run, so the banner shows again", async () => {
  desk.run = 111;
  let ui = await mount(
    <>
      <UnsandboxedBanner />
      <WarningMarks />
    </>,
  );
  expect(ui.text()).toContain("Unsandboxed: desk was started with DESK_UNSANDBOXED=1");
  await ui.press(HIDE);
  expect(ui.text()).toBe("Unsandboxed");
  await ui.unmount();

  ui = await mount(<UnsandboxedBanner />);
  expect(ui.text()).not.toContain("DESK_UNSANDBOXED");
  await ui.unmount();

  desk.run = 222;
  ui = await mount(<UnsandboxedBanner />);
  expect(ui.text()).toContain("DESK_UNSANDBOXED=1");
  await ui.unmount();
  showWarning("unsandboxed");
});

test("unsandboxed: a restart with the tab open, seen as the socket dropping and returning, shows the banner again", async () => {
  desk.run = 111;
  const store = createStore();
  store.apply({ type: "synced", cursor: 0 });
  const ui = await mount(
    <>
      <UnsandboxedBanner />
      <WarningMarks />
    </>,
    store,
  );
  await ui.press(HIDE);
  expect(ui.text()).toBe("Unsandboxed");

  await act(async () => store.setConnection("lost"));
  desk.run = 222;
  await act(async () => store.setConnection("connecting"));
  await act(async () => store.apply({ type: "synced", cursor: 0 }));
  await act(async () => Bun.sleep(20));
  expect(ui.text()).toContain("DESK_UNSANDBOXED=1");

  await ui.unmount();
  showWarning("unsandboxed");
});

test("two tabs: a hide in one never brings back a hide the other undid, and an open tab follows the other", async () => {
  const ui = await mount(<WarningBox warning="w-tabs" />);
  const anotherTab = (key: string, value: string | null) => {
    if (value === null) kept.delete(key);
    else kept.set(key, value);
    globalThis.dispatchEvent(Object.assign(new Event("storage"), { key }));
  };

  // Another tab hid it: this tab shows the hide at once.
  await act(async () => anotherTab("desk.hiddenWarnings", JSON.stringify({ "w-tabs": "s1" })));
  expect(ui.has(HIDE)).toBe(false);
  // Another tab showed it again.
  await act(async () => anotherTab("desk.hiddenWarnings", "{}"));
  expect(ui.has(HIDE)).toBe(true);

  // This tab's copy is old: another tab hid w-other, and this tab never heard.
  // Hiding something here must keep it, and showing must not bring back a hide undone elsewhere.
  kept.set("desk.hiddenWarnings", JSON.stringify({ "w-other": "s9" }));
  await act(async () => hideWarning("w-tabs", "s1"));
  expect(JSON.parse(kept.get("desk.hiddenWarnings")!)).toEqual({ "w-other": "s9", "w-tabs": "s1" });
  kept.set("desk.hiddenWarnings", JSON.stringify({ "w-other": "s9", "w-tabs": "s1", "w-third": "s2" }));
  await act(async () => showWarning("w-tabs"));
  expect(JSON.parse(kept.get("desk.hiddenWarnings")!)).toEqual({ "w-other": "s9", "w-third": "s2" });

  await ui.unmount();
});

test("unsandboxed: the banner says what turned the sandbox off, and a new cause shows it again", async () => {
  let ui = await mount(<UnsandboxedBanner by="settings" />);
  expect(ui.text()).toContain("Unsandboxed: you turned the sandbox off in Settings → Guard rails");
  await ui.press(HIDE);
  expect(ui.text()).not.toContain("Settings → Guard rails");
  await ui.unmount();

  ui = await mount(<UnsandboxedBanner by="still-running" />);
  expect(ui.text()).toContain("Unsandboxed: the sandbox is back on, but programs started while it was off still run");
  await ui.unmount();
  showWarning("unsandboxed");
});

test("Claude isn't connected: hidden by its ✕, back from its mark", async () => {
  desk.models = [{ id: "gpt-x", provider: "openai", name: "GPT", label: "GPT" }];
  const status = { llm: "fake", version: "1", defaultWorkspace: "/w" } as any;
  // The model list is shared by the whole page, and another test file may have asked already.
  await refreshModels();
  const ui = await mount(
    <>
      <FakeModelBanner store={createStore()} status={status} page={null} />
      <WarningMarks />
    </>,
  );
  expect(ui.text()).toContain("Claude isn't connected: Claude chats get canned replies");
  await ui.press(HIDE);
  expect(ui.text()).toBe("Claude isn't connected");
  await ui.press("Show warning: Claude isn't connected");
  expect(ui.text()).toContain("Claude isn't connected: Claude chats get canned replies");
  await ui.unmount();
  showWarning("model-connection");
  // Other test files read the same list.
  desk.models = [];
  await refreshModels();
});

const grant: [string, unknown] = ["perm.rule", { rule: { tool: "run_command", match: "network", effect: "allow" } }];

test("network: hidden for this chat only, and a new grant in another folder shows it again", async () => {
  const store = createStore();
  store.apply({ type: "synced", cursor: 0 });
  const send = (type: string, data: unknown, thread: string) => act(async () => store.apply({ type: "event", event: event(type, data, thread) }));
  const created = (thread: string) => send("thread.created", { title: `Title ${thread}`, model: "m", effort: "medium", system: "s", workspace: "/a" }, thread);
  const ui = await mount(
    <>
      <NetworkBadge thread="n1" />
      <NetworkBadge thread="n2" />
      <WarningMarks />
    </>,
    store,
  );
  await created("n1");
  await created("n2");
  await send(...(["perm.rule", grant[1], "n1"] as [string, unknown, string]));
  await send(...(["perm.rule", grant[1], "n2"] as [string, unknown, string]));
  const banner = "Network is allowed for every command and the browser in this chat";
  expect(ui.text().split(banner).length).toBe(3);

  await ui.press(HIDE);
  expect(ui.text().split(banner).length).toBe(2);
  expect(ui.text()).toContain("Network allowed: Title n1");

  await send("thread.workspace_changed", { workspace: "/b", previous: "/a", by: "owner" }, "n1");
  expect(ui.text()).not.toContain("Network allowed: Title n1");
  await send(...(["perm.rule", grant[1], "n1"] as [string, unknown, string]));
  expect(ui.text().split(banner).length).toBe(3);
  await ui.unmount();
  showWarning("network:n1");
});
