// The workspace package as a browser shows it: the chat header's folder and
// its move panel, and the timeline's notice of a move with Move back.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { approvals } from "../../src/web/packages/safety/approvals.tsx";
import { rewind } from "../../src/web/packages/safety/rewind.tsx";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { FolderHeader } from "../../src/web/packages/workspace/header.tsx";
import { WorkspaceChanged } from "../../src/web/packages/workspace/notice.tsx";
import type { Contribution } from "../../src/web/slots.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown, thread = "t1"): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const rule = { tool: "run_command", effect: "allow", match: "curl" };

// A thread in /home/me/ws-a, with whatever happened after.
function thread(...after: [string, unknown][]): Store {
  const store = createStore();
  const events = [event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s", workspace: "/home/me/ws-a" })];
  for (const [type, data] of after) events.push(event(type, data));
  for (const each of events) store.apply({ type: "event", event: each });
  return store;
}

const realFetch = globalThis.fetch;
let posted: { url: string; body: any }[] = [];
let answer: () => Response = () => Response.json({ changed: true });
let recent: () => Response | Promise<Response>;
let browsed: string[] = [];
beforeEach(() => {
  posted = [];
  browsed = [];
  answer = () => Response.json({ changed: true });
  recent = () => Response.json([{ path: "/home/me/ws-b", threads: 2 }, { path: "/gone", threads: 1, problem: "/gone is not an existing folder" }]);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/workspaces") return recent();
    if (url.startsWith("/api/folders")) {
      browsed.push(url);
      const path = new URL(url, "http://desk").searchParams.get("path");
      return Response.json({ path, parent: "/home/me", home: "/home/me", entries: [{ name: "lib", git: false, hidden: false }], more: false });
    }
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return answer();
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}

async function mount(store: Store, element: ReactNode) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}>{element}</StoreContext.Provider>));
  const button = (label: string) => propsOf(find(dom.container, (node) => node.tagName === "button" && node.textContent === label));
  return {
    button,
    text: () => dom.container.textContent as string,
    click: (label: string) => act(async () => button(label).onClick({ detail: 1 })),
    type: (value: string) => act(async () => propsOf(find(dom.container, (node) => node.tagName === "label" && node.textContent.startsWith("Other folder…")).childNodes[1]).onChange({ target: { value } })),
    async unmount() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}

test("the header shows the folder's name; the panel offers recent folders and posts the chosen one from the shown folder", async () => {
  const ui = await mount(thread(), <FolderHeader thread="t1" />);
  expect(ui.text()).toContain("Folder: ws-a");
  await ui.click("Change");
  expect(ui.text()).toContain("/home/me/ws-b 2 chats");
  expect(ui.text()).toContain("/gone is not an existing folder");
  expect(ui.button("/gone").disabled).toBe(true);
  await ui.click("/home/me/ws-b");
  await ui.click("Move");
  expect(posted).toEqual([{ url: "/api/threads/t1/workspace", body: { path: "/home/me/ws-b", from: "/home/me/ws-a", keepRules: false } }]);
  await ui.unmount();
});

test("the store follows a move, so the header shows the new folder", async () => {
  const store = thread(["thread.workspace_changed", { workspace: "/home/me/ws-b", previous: "/home/me/ws-a", by: "owner" }]);
  expect(store.get().threads.get("t1")?.workspace).toBe("/home/me/ws-b");
  const ui = await mount(store, <FolderHeader thread="t1" />);
  expect(ui.text()).toContain("Folder: ws-b");
  await ui.unmount();
});

test("keeping 'Always' answers is offered only for rules given in this folder", async () => {
  const before = await mount(thread(["perm.rule", { rule }], ["thread.workspace_changed", { workspace: "/x", previous: "/home/me/ws-a", by: "owner" }]), <FolderHeader thread="t1" />);
  await before.click("Change");
  expect(before.text()).not.toContain("Keep this chat");
  await before.unmount();

  const ui = await mount(thread(["perm.rule", { rule }]), <FolderHeader thread="t1" />);
  await ui.click("Change");
  expect(ui.text()).toContain(`Keep this chat's "Always" answers (1)`);
  await ui.type("../b");
  await ui.click("Move");
  expect(posted[0]!.body).toEqual({ path: "../b", from: "/home/me/ws-a", keepRules: false });
  await ui.unmount();
});

test("while a reply runs, Change is disabled and says why", async () => {
  const ui = await mount(thread(["execution.started", { executionId: "x1" }]), <FolderHeader thread="t1" />);
  expect(ui.button("Change").disabled).toBe(true);
  expect(ui.text()).toContain("Stop the reply to change folders");
  await ui.unmount();
});

test("recent folders that arrive after Cancel or a move don't reopen the panel", async () => {
  for (const close of ["Cancel", "Move"]) {
    let arrive: (res: Response) => void = () => {};
    recent = () => new Promise((resolve) => (arrive = resolve));
    const ui = await mount(thread(), <FolderHeader thread="t1" />);
    await ui.click("Change");
    await ui.type("../b");
    await ui.click(close);
    await act(async () => arrive(Response.json([{ path: "/home/me/ws-b", threads: 2 }])));
    expect(ui.text()).not.toContain("Cancel");
    await ui.unmount();
  }
});

test("a refused move shows the server's words and keeps the panel open", async () => {
  answer = () => new Response("/nope is not an existing folder", { status: 400 });
  const ui = await mount(thread(), <FolderHeader thread="t1" />);
  await ui.click("Change");
  await ui.type("/nope");
  await ui.click("Move");
  expect(ui.text()).toContain("/nope is not an existing folder");
  expect(ui.button("Move")).toBeDefined();
  await ui.unmount();
});

test("the notice shows paths as text, and says who moved the chat", () => {
  const moved = event("thread.workspace_changed", { workspace: "/home/me/<b>bold</b>", previous: "/home/me/ws-a", by: "model", callId: "c1" });
  const html = renderToStaticMarkup(<WorkspaceChanged event={moved} events={[moved]} store={createStore()} />);
  expect(html).toContain("Moved to /home/me/&lt;b&gt;bold&lt;/b&gt; (from /home/me/ws-a), by the model, with your approval.");
  expect(html).not.toContain("<b>");
});

test("Move back posts the previous folder from the notice's own folder, and shows a refusal", async () => {
  const moved = event("thread.workspace_changed", { workspace: "/home/me/ws-b", previous: "/home/me/ws-a", by: "owner" });
  const store = thread();
  const ui = await mount(store, <WorkspaceChanged event={moved} events={[moved]} store={store} />);
  expect(ui.text()).toContain("by you.");
  answer = () => new Response("This chat moved to /home/me/ws-c meanwhile; check the folder and try again.", { status: 409 });
  await ui.click("Move back");
  expect(posted).toEqual([{ url: "/api/threads/t1/workspace", body: { path: "/home/me/ws-a", from: "/home/me/ws-b", keepRules: false } }]);
  expect(ui.text()).toContain("This chat moved to /home/me/ws-c meanwhile");
  await ui.unmount();
});

test("the sidebar shows each chat's folder name, with the full path as its title", () => {
  const html = renderToStaticMarkup(
    <StoreContext.Provider value={thread()}>
      <Sidebar store={thread()} active={null} defaultWorkspace="/home/me" version="" />
    </StoreContext.Provider>,
  );
  expect(html).toContain(`<span class="thread-folder" title="/home/me/ws-a">ws-a</span>`);
});

test("an ask that may only be allowed once has no Always", () => {
  const Card = (approvals.slots!["message.renderer"] as Contribution).render!;
  const ask = { executionId: "x1", callId: "c1", askId: "a1", tool: "change_workspace", reason: "r", summary: "s" };
  const render = (data: unknown) => {
    const asked = event("perm.asked", data);
    return renderToStaticMarkup(<Card event={asked} events={[asked]} store={createStore()} />);
  };
  expect(render(ask)).toContain("Always for this thread");
  expect(render({ ...ask, once: true })).not.toContain("Always");
  expect(render({ ...ask, once: true })).toContain("Deny");
});

test("the rewind confirm names a checkpoint's folder this chat no longer works in", async () => {
  const changes = { files: ["notes.txt"], workspace: "/home/me/ws-a", current: false };
  globalThis.fetch = (async () => Response.json(changes)) as unknown as typeof fetch;
  const Action = (rewind.slots!["message.renderer"] as Contribution[])[0]!.render!;
  const checkpoint = event("checkpoint.created", { executionId: "x1", step: 1, commit: "abc", workspace: "/home/me/ws-a" });
  const store = thread();
  const ui = await mount(store, <Action event={checkpoint} events={[checkpoint]} store={store} />);
  await ui.click("Rewind files to before this step");
  expect(ui.text()).toContain("These files are in /home/me/ws-a, which this chat no longer works in.");
  expect(ui.text()).toContain("notes.txt");

  globalThis.fetch = (async () => Response.json({ ...changes, current: true })) as unknown as typeof fetch;
  await ui.click("Cancel");
  await ui.click("Rewind files to before this step");
  expect(ui.text()).not.toContain("no longer works in");
  await ui.unmount();
});

// UAT1-7 (WD-4): moving to the folder the chat is already in is not a choice.
test("the panel's recent folders leave out the chat's own folder", async () => {
  recent = () => Response.json([{ path: "/home/me/ws-a", threads: 3 }, { path: "/home/me/ws-b", threads: 2 }]);
  const ui = await mount(thread(), <FolderHeader thread="t1" />);
  await ui.click("Change");
  expect(ui.text()).toContain("/home/me/ws-b 2 chats");
  expect(ui.text()).not.toContain("/home/me/ws-a 3 chats");
  await ui.unmount();
});

// The owner asked for a folder picker, not only a text field (2026-12-19).
test("Browse in the move panel starts at the chat's own folder, and its choice is posted", async () => {
  const ui = await mount(thread(), <FolderHeader thread="t1" />);
  await ui.click("Change");
  await ui.click("Browse");
  expect(browsed).toEqual([`/api/folders?path=${encodeURIComponent("/home/me/ws-a")}`]);
  await ui.click("lib");
  await ui.click("Use this folder");
  await ui.click("Move");
  expect(posted.at(-1)!.body).toEqual({ path: "/home/me/ws-a/lib", from: "/home/me/ws-a", keepRules: false });
  await ui.unmount();
});
