// New thread in a folder with instruction files the owner hasn't approved asks
// first: Use approves each file's hash then starts, Not now starts without,
// Review shows the text plain (docs/spec/memory.md, decision 4).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { NewThread } from "../../src/web/packages/threads/new-thread.tsx";
import { installDom } from "./dom.ts";

const file = { path: "/home/me/work/AGENTS.md", label: "AGENTS.md", hash: "a".repeat(64), state: "new", bytes: 2150 };
const realFetch = globalThis.fetch;
let listing: object;
let fileText: string;
let calls: { path: string; body?: any }[];
let dom: ReturnType<typeof installDom>;
let root: any;

beforeEach(async () => {
  calls = [];
  fileText = "<b>Use tabs.</b>";
  listing = { workspace: "/home/me/work", folder: "/home/me/work", owner: null, files: [file], skipped: [] };
  (globalThis as any).location = { hash: "" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path.startsWith("/api/instructions/file")) return Response.json({ label: "AGENTS.md", hash: file.hash, state: "new", text: fileText });
    if (path.startsWith("/api/instructions/approve")) return Response.json({ ok: true });
    if (path.startsWith("/api/instructions")) return Response.json(listing);
    if (path === "/api/models") return Response.json([]);
    return Response.json({ id: "t9" });
  }) as any;
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<NewThread defaultWorkspace="/home/me" />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(match: (node: any) => boolean, at: any = dom.container): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}
const button = (text: string) => find((node) => node.tagName === "button" && node.textContent === text);
const click = (node: any) => act(async () => reactProps(node).onClick({ detail: 1 }));
const question = () => find((node) => node.attributes?.["aria-label"] === "Project instructions");
const posted = () => calls.filter((call) => call.body !== undefined).map((call) => [call.path, call.body]);

test("a folder with a new AGENTS.md asks once, and Use approves its hash before the chat starts", async () => {
  await click(button("New thread"));
  expect(question().textContent).toBe("This folder has AGENTS.md (2.1 KB). Use it in chats here? Use · Review · Not now");
  expect(posted()).toEqual([]);
  await click(button("Use"));
  expect(posted()).toEqual([
    ["/api/instructions/approve", { workspace: "/home/me/work", path: file.path, hash: file.hash }],
    ["/api/threads", {}],
  ]);
  expect(question()).toBeUndefined();
  expect((globalThis as any).location.hash).toBe("#t-t9");
});

test("Not now starts the chat without approving anything", async () => {
  await click(button("New thread"));
  await click(button("Not now"));
  expect(posted()).toEqual([["/api/threads", {}]]);
});

test("Review shows the file's text as plain text, never as HTML", async () => {
  await click(button("New thread"));
  await click(button("Review"));
  const pre = find((node) => node.tagName === "pre");
  expect(pre.textContent).toBe("<b>Use tabs.</b>");
  expect(find((node) => node.tagName === "b")).toBeUndefined();
});

test("a changed file asks to use the new one", async () => {
  listing = { ...listing, files: [{ ...file, state: "changed" }] };
  await click(button("New thread"));
  expect(question().textContent).toBe("AGENTS.md changed since you approved it. Use the new one · Review · Not now");
});

test("a folder whose files are all approved, or a listing that fails, starts at once", async () => {
  listing = { ...listing, files: [{ ...file, state: "approved" }] };
  await click(button("New thread"));
  listing = { error: "nope" };
  await click(button("New thread"));
  expect(question()).toBeUndefined();
  expect(posted()).toEqual([["/api/threads", {}], ["/api/threads", {}]]);
});

// The file changed after the listing; Use must approve the text Review showed,
// not the listed hash, and the line shows the file as it is now.
test("after Review, Use approves the hash of the text shown", async () => {
  const shown = { label: "AGENTS.md", hash: "b".repeat(64), state: "new", text: "Use spaces." };
  const listedFetch = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/instructions/file")) return Response.json(shown);
    return listedFetch(path, init);
  }) as any;
  await click(button("New thread"));
  await click(button("Review"));
  expect(question().textContent).toStartWith("This folder has AGENTS.md (11 bytes). Use it in chats here?");
  await click(button("Use"));
  expect(posted()[0]).toEqual(["/api/instructions/approve", { workspace: "/home/me/work", path: file.path, hash: shown.hash }]);
});

// Audit 2, UI-1: an approved file goes into chats' system prompts as it is,
// so a payload in Unicode tags or behind a bidi override must not draw as nothing.
test("Review marks hidden characters and says chats read them", async () => {
  fileText = "Use tabs.\u202E" + String.fromCodePoint(0xe0072, 0xe0075, 0xe006e);
  await click(button("New thread"));
  await click(button("Review"));
  const pre = find((node) => node.tagName === "pre");
  expect(pre.textContent).toBe("Use tabs.[U+202E][U+E0072][U+E0075][U+E006E]");
  expect(find((node) => node.tagName === "mark")?.textContent).toBe("[U+202E]");
  expect(question().textContent).toContain("This text holds hidden characters, shown above as [U+…]. Chats that use this file read them too.");
});

// A file saved on Windows: CRLF line ends and a leading byte-order mark hide
// nothing, so they show as plain line breaks with no note. A CR inside a line
// and a BOM past the start still do.
test("Review shows a CRLF file with a BOM plain, and still marks a lone CR", async () => {
  fileText = "\uFEFF# Rules\r\nUse tabs.\r\nRun bun test before a commit.\r\n";
  await click(button("New thread"));
  await click(button("Review"));
  expect(find((node) => node.tagName === "pre").textContent).toBe("# Rules\nUse tabs.\nRun bun test before a commit.\n");
  expect(question().textContent).not.toContain("hidden characters");
  await click(button("Review"));
  fileText = "Use tabs.\rRun x\uFEFF\r\n";
  await click(button("Review"));
  expect(find((node) => node.tagName === "pre").textContent).toBe("Use tabs.[U+000D]Run x[U+FEFF]\n");
  expect(question().textContent).toContain("Chats that use this file read them too.");
});
