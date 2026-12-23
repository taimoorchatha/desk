// The page's side of downloads (#116), on the fake DOM: a code block, a diff
// and the chat each fetch from desk's guarded route, and the browser gets the
// bytes as an inert blob saved under the name desk gave.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, type ReactElement } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { download } from "../../src/web/download.tsx";
import { Markdown } from "../../src/web/markdown.tsx";
import { chat } from "../../src/web/packages/chat.tsx";
import { downloads } from "../../src/web/packages/downloads/index.tsx";
import { toolTimeline } from "../../src/web/packages/tools.tsx";
import { putBack, register, registeredIds, unregister, type DeskPackage } from "../../src/web/slots.tsx";
import { TabThreadContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

// Only the packages whose slots the buttons sit in, and the one that fills
// them: the others' event actions need the App's store. Another test file in
// the same run may have registered them already, and keeps them.
let ours: DeskPackage[] = [];
beforeAll(() => {
  ours = [chat, toolTimeline, downloads].filter((pkg) => !registeredIds().includes(pkg.id));
  for (const pkg of ours) register(pkg);
});
afterAll(() => {
  for (const pkg of ours) unregister(pkg.id);
});

type Saved = { name: string; type: string; text: string };
let requested: string[] = [];
let saved: Saved[] = [];
let answer: () => Response;
const realFetch = globalThis.fetch;
const realCreate = URL.createObjectURL;
const realRevoke = URL.revokeObjectURL;

beforeEach(() => {
  requested = [];
  saved = [];
  answer = () => new Response("x", { headers: { "content-disposition": "attachment; filename*=UTF-8''app.ts" } });
  globalThis.fetch = (async (path: string) => {
    requested.push(path);
    return answer();
  }) as typeof fetch;
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = (blob: Blob) => {
    blobs.set("blob:1", blob);
    return "blob:1";
  };
  URL.revokeObjectURL = () => {};
  // An <a> whose click is the browser saving the blob it links to.
  (globalThis as any).__link = (link: any) => {
    link.click = async () => {
      const blob = blobs.get(link.href)!;
      saved.push({ name: link.download, type: blob.type, text: await blob.text() });
    };
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  URL.createObjectURL = realCreate;
  URL.revokeObjectURL = realRevoke;
});

function allNodes(node: any): any[] {
  return [node, ...(node.childNodes ?? []).flatMap(allNodes)];
}
const buttons = (root: any, text: string) => allNodes(root).filter((node) => node.nodeName === "BUTTON" && node.textContent === text);
const click = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!].onClick();

async function render(element: ReactElement, then: (container: any) => Promise<void>) {
  const dom = installDom();
  const make = (globalThis as any).document.createElement;
  (globalThis as any).document.createElement = (tag: string) => {
    const element = make(tag);
    if (tag === "a") (globalThis as any).__link(element);
    return element;
  };
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(element));
    await then(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

// Lets the click's fetch, its body and the save settle.
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

function event(type: string, data: unknown, cursor: number): StoredEvent {
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at: "0", epoch: 0, data, cursor };
}
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

test("a reply's code blocks download by their number, nested ones counted in order", async () => {
  const Reply = (chat.slots!["message.renderer"] as any[]).find((entry) => entry.type === "msg.assistant").render;
  const text = "```ts\na\n```\n\n- item\n\n  ```py\n  b\n  ```";
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage }, 2);
  const inBranch = <TabThreadContext.Provider value="branch1"><Reply event={reply} events={[reply]} /></TabThreadContext.Provider>;
  await render(inBranch, async (container) => {
    const found = buttons(container, "Download");
    expect(found.length).toBe(2);
    for (const button of found) await act(async () => click(button));
    await settle();
    expect(requested).toEqual(["/api/threads/branch1/download/code?event=e2&block=0", "/api/threads/branch1/download/code?event=e2&block=1"]);
    expect(saved[0]).toEqual({ name: "app.ts", type: "application/octet-stream", text: "x" });
  });
});

test("markdown from anywhere but a reply has nothing to download from", async () => {
  await render(<Markdown text={"```ts\na\n```"} />, async (container) => {
    expect(buttons(container, "Download")).toEqual([]);
    expect(buttons(container, "Copy").length).toBe(1);
  });
});

test("a diff's Download fetches the file the step wrote, by its path in the chat's folder", async () => {
  const Timeline = (toolTimeline.slots!["message.renderer"] as any).render;
  const started = event("tool.started", { executionId: "x1", callId: "a", name: "write_file", input: {}, title: "write src/a b.ts", kind: "edit" }, 1);
  const display = { type: "diff", path: "src/a b.ts", before: "", after: "x", line: 1 };
  const ended = event("tool.ended", { executionId: "x1", callId: "a", status: "completed", output: "ok", ms: 1, display }, 2);
  const chat = <TabThreadContext.Provider value="t1"><Timeline event={started} events={[started, ended]} /></TabThreadContext.Provider>;
  await render(chat, async (container) => {
    await act(async () => click(buttons(container, "▸ Ran 1 step")[0]));
    await act(async () => click(buttons(container, "Download")[0]));
    await settle();
    expect(requested).toEqual(["/api/threads/t1/download/file?path=src%2Fa+b.ts"]);
  });
});

test("turned off, the downloads package takes every Download with it", async () => {
  const Reply = (chat.slots!["message.renderer"] as any[]).find((entry) => entry.type === "msg.assistant").render;
  const Timeline = (toolTimeline.slots!["message.renderer"] as any).render;
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text: "```ts\na\n```", citations: null }], stopReason: "end_turn", usage }, 2);
  const started = event("tool.started", { executionId: "x1", callId: "a", name: "write_file", input: {}, title: "write a.ts", kind: "edit" }, 3);
  const display = { type: "diff", path: "a.ts", before: "", after: "x", line: 1 };
  const ended = event("tool.ended", { executionId: "x1", callId: "a", status: "completed", output: "ok", ms: 1, display }, 4);
  const tree = (
    <TabThreadContext.Provider value="t1">
      <Reply event={reply} events={[reply]} />
      <Timeline event={started} events={[started, ended]} />
    </TabThreadContext.Provider>
  );
  await render(tree, async (container) => {
    await act(async () => click(buttons(container, "▸ Ran 1 step")[0]));
    expect(buttons(container, "Download").length).toBe(2);
    await act(async () => unregister("downloads"));
    try {
      expect(registeredIds()).not.toContain("downloads");
      expect(buttons(container, "Download").length).toBe(0);
      expect(buttons(container, "Copy").length).toBeGreaterThan(0);
    } finally {
      await act(async () => putBack(downloads));
    }
    expect(buttons(container, "Download").length).toBe(2);
  });
});

test("a refusal shows desk's words and saves nothing", async () => {
  answer = () => new Response("../x is outside the workspace (/w)", { status: 403 });
  const Reply = (chat.slots!["message.renderer"] as any[]).find((entry) => entry.type === "msg.assistant").render;
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text: "```\na\n```", citations: null }], stopReason: "end_turn", usage }, 2);
  await render(<Reply event={reply} events={[reply]} />, async (container) => {
    await act(async () => click(buttons(container, "Download")[0]));
    await settle();
    expect(saved).toEqual([]);
    expect(container.textContent).toContain("../x is outside the workspace (/w)");
  });
});

test("an error page in place of a download is never shown as the error", async () => {
  await render(<div />, async () => {
    answer = () => new Response("<!DOCTYPE html><html><body>Bun error</body></html>", { status: 500, headers: { "content-type": "text/html" } });
    await expect(download("/api/threads/t1/download")).rejects.toThrow("desk answered with an error page (HTTP 500); its terminal says why");
    answer = () => new Response("<html>Bad gateway</html>", { status: 502 });
    await expect(download("/api/threads/t1/download")).rejects.toThrow("desk isn't answering right now. Is it running?");
    await settle();
  });
  expect(saved).toEqual([]);
});

test("the chat downloads from its row and from the palette", async () => {
  const items = downloads.slots!["context.menu"] as any[];
  const byId = (id: string) => items.find((item) => item.id === id);
  const ctx = (target: unknown) => ({ store: null, thread: "t9", picked: { target, element: null } });
  await render(<div />, async () => {
    await byId("downloads.chat").run(ctx({ kind: "chat", thread: "t9" }));
    await (downloads.slots!.command as any).run({ thread: "t9" });
    expect(await (downloads.slots!.command as any).run({ thread: "" })).toBe("Open a chat first.");
  });
  expect(requested).toEqual(["/api/threads/t9/download", "/api/threads/t9/download"]);
});

test("a step's Download file shows only for a step that wrote a file", async () => {
  const item = (downloads.slots!["context.menu"] as any[]).find((each) => each.id === "downloads.file");
  const started = event("tool.started", { executionId: "x1", callId: "a", name: "edit_file", input: {}, title: "edit a.md", kind: "edit" }, 1);
  const ended = event("tool.ended", { executionId: "x1", callId: "a", status: "completed", output: "ok", ms: 1, display: { type: "diff", path: "a.md", before: "", after: "" } }, 2);
  const shell = event("tool.started", { executionId: "x1", callId: "b", name: "run_command", input: {}, title: "ls", kind: "execute" }, 3);
  const store = { viewOf: () => [started, ended, shell] };
  const ctx = (id: string) => ({ store, thread: "t1", picked: { target: { kind: "tool", thread: "b1", event: id }, element: null } });
  expect(item.hidden(ctx("e3"))).toBe(true);
  expect(item.hidden(ctx("e1"))).toBe(false);
  await render(<div />, () => item.run(ctx("e1")));
  expect(requested).toEqual(["/api/threads/b1/download/file?path=a.md"]);
});

// write_file keeps no diff of a change over 200 KB, so a big new file has none.
test("a step that wrote a file with no diff downloads it by the path it was given", async () => {
  const item = (downloads.slots!["context.menu"] as any[]).find((each) => each.id === "downloads.file");
  const big = event("tool.started", { executionId: "x1", callId: "a", name: "write_file", input: { path: "data.csv" }, title: "write data.csv", kind: "edit" }, 1);
  const bigEnded = event("tool.ended", { executionId: "x1", callId: "a", status: "completed", output: "Created data.csv", ms: 1 }, 2);
  const redacted = event("tool.started", { executionId: "x1", callId: "b", name: "edit_file", input: {}, title: "edit", kind: "edit" }, 3);
  const redactedEnded = event("tool.ended", { executionId: "x1", callId: "b", status: "completed", output: "", ms: 1 }, 5);
  const read = event("tool.started", { executionId: "x1", callId: "c", name: "read_file", input: { path: "a.md" }, title: "read a.md", kind: "read" }, 4);
  const readEnded = event("tool.ended", { executionId: "x1", callId: "c", status: "completed", output: "", ms: 1 }, 6);
  const running = event("tool.started", { executionId: "x1", callId: "d", name: "write_file", input: { path: "b.csv" }, title: "write b.csv", kind: "edit" }, 7);
  const failed = event("tool.started", { executionId: "x1", callId: "f", name: "write_file", input: { path: "c.csv" }, title: "write c.csv", kind: "edit" }, 8);
  const failedEnded = event("tool.ended", { executionId: "x1", callId: "f", status: "error", output: "No room", ms: 1 }, 9);
  const store = { viewOf: () => [big, bigEnded, redacted, redactedEnded, read, readEnded, running, failed, failedEnded] };
  const ctx = (id: string) => ({ store, thread: "t1", picked: { target: { kind: "tool", thread: "t1", event: id }, element: null } });
  expect(item.hidden(ctx("e1"))).toBe(false);
  expect(item.hidden(ctx("e3"))).toBe(true);
  expect(item.hidden(ctx("e4"))).toBe(true);
  expect(item.hidden(ctx("e7"))).toBe(true);
  expect(item.hidden(ctx("e8"))).toBe(true);
  await render(<div />, () => item.run(ctx("e1")));
  expect(requested).toEqual(["/api/threads/t1/download/file?path=data.csv"]);
});

test("download names the file from desk's header, and falls back when there is none", async () => {
  await render(<div />, async () => {
    answer = () => new Response("é", { headers: { "content-type": "text/html", "content-disposition": "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.md" } });
    await download("/api/threads/t1/download");
    answer = () => new Response("y");
    await download("/api/threads/t1/download");
    await settle();
  });
  expect(saved).toEqual([
    { name: "résumé.md", type: "application/octet-stream", text: "é" },
    { name: "download", type: "application/octet-stream", text: "y" },
  ]);
});
