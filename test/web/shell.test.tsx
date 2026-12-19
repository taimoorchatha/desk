import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App, type ShellProps } from "../../src/web/app.tsx";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { definePackage, register, Slot, unregister, type ChatPanelProps, type ComposerActionProps, type ThreadsPanelProps } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

function render(events: StoredEvent[]): string {
  const store = createStore();
  for (const e of events) store.apply({ type: "event", event: e });
  (globalThis as any).location = { hash: "#t-t1" };
  return renderToStaticMarkup(<App store={store} />);
}

const created = event("thread.created", { title: "Shell thread", model: "m", effort: "medium", system: "s" });

// The registry is shared by every test file, so the test shell is always turned off again.
test("a package in the shell slot draws the page, and without it desk shows the single chat view", () => {
  function TestShell({ store }: ShellProps) {
    return (
      <div className="test-shell">
        <Slot name="panel" keyedBy="chat" props={{ store, thread: "t1" }} />
      </div>
    );
  }
  register(definePackage({ id: "test-shell", slots: { shell: { render: TestShell } } }));
  try {
    const html = render([created]);
    expect(html).toContain('class="test-shell"');
    expect(html).toContain("Message desk");
  } finally {
    unregister("test-shell");
  }
});

test("with no shell package, the single chat view shows the sidebar and the hash's thread", () => {
  // Turning off the built-in pane shell, if it's there, and turning it back on after.
  const panes = builtinPackages.find((pkg) => pkg.id === "panes");
  if (panes) unregister(panes.id);
  try {
    const html = render([created, event("msg.user", { text: "Hello from one view", clientId: "c1" })]);
    expect(html).toContain('<main class="chat">');
    expect(html).toContain('class="sidebar"');
    expect(html).toContain("Hello from one view");
  } finally {
    if (panes) register(panes);
  }
});

test("a chat is whatever fills the chat panel, in the panes and in the single view", () => {
  const chatView = builtinPackages.find((pkg) => pkg.id === "chat-view")!;
  const panes = builtinPackages.find((pkg) => pkg.id === "panes")!;
  const OwnChat = ({ thread, autoFocus }: ChatPanelProps) => <p>{`own chat of ${thread}, focus ${autoFocus}`}</p>;
  unregister(chatView.id);
  register(definePackage({ id: "test-chat", slots: { panel: { kind: "chat", render: OwnChat } } }));
  try {
    const inPanes = render([created]);
    expect(inPanes).toContain("own chat of t1, focus true");
    expect(inPanes).not.toContain("Message desk");
    unregister(panes.id);
    expect(render([created])).toContain("own chat of t1, focus undefined");
  } finally {
    unregister("test-chat");
    register(chatView);
    // Unregistering a package that isn't registered changes nothing.
    unregister(panes.id);
    register(panes);
  }
});

test("the thread list is whatever fills the threads panel, on a page, in the panes and in the single view", () => {
  const threads = builtinPackages.find((pkg) => pkg.id === "threads")!;
  const panes = builtinPackages.find((pkg) => pkg.id === "panes")!;
  const OwnList = ({ active, defaultWorkspace }: ThreadsPanelProps) => <p>{`own list, ${active} open, new in ${defaultWorkspace}`}</p>;
  unregister(threads.id);
  register(definePackage({ id: "test-list", slots: { panel: { kind: "threads", render: OwnList } } }));
  try {
    const inPanes = render([created]);
    expect(inPanes).toContain("own list, t1 open");
    expect(inPanes).not.toContain('class="sidebar"');
    (globalThis as any).location = { hash: "#settings" };
    expect(renderToStaticMarkup(<App store={createStore()} />)).toContain("own list, null open");
    unregister(panes.id);
    expect(render([created])).toContain("own list, t1 open");
  } finally {
    unregister("test-list");
    register(threads);
    unregister(panes.id);
    register(panes);
  }
});

test("each composer has a place for actions, told its thread and whether it's running", () => {
  function Picker({ thread, running }: ComposerActionProps) {
    return <select className="test-picker" disabled={running} aria-label={`model for ${thread}`} />;
  }
  register(definePackage({ id: "test-picker", slots: { "composer.action": { render: Picker } } }));
  try {
    const html = render([created, event("execution.started", { executionId: "x1" })]);
    expect(html).toContain('class="test-picker" disabled=""');
    expect(html).toContain('aria-label="model for t1"');
  } finally {
    unregister("test-picker");
  }
});

test("the store says once when the first replay has finished", () => {
  const store = createStore();
  let calls = 0;
  store.subscribe("synced", () => (calls += 1));
  expect(store.get().synced).toBe(false);
  store.apply({ type: "synced", cursor: 3 });
  store.apply({ type: "synced", cursor: 5 });
  expect(store.get().synced).toBe(true);
  expect(calls).toBe(1);
});
