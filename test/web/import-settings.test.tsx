// Settings, Import: a row per source, Check's line of counts, Import with its
// bar and Cancel, Undo and Restore, and the recent imports. Against a fake
// desk that records every request.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { JobProgress } from "../../src/import/job.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { builtinReaders } from "../../src/import/readers/index.ts";
import { ImportSection, sourceName } from "../../src/web/packages/import/settings.tsx";
import { checkLine } from "../../src/web/packages/import/source-row.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const sources = [
  { id: "claude-code", name: "Claude Code", confidence: "inferred", path: "/home/me/.claude/projects", chats: 241 },
  { id: "chatgpt", name: "ChatGPT export", confidence: "inferred" },
];

function progress(extra: Partial<JobProgress> = {}): JobProgress {
  return {
    status: "done",
    chats: { new: 212, same: 29, grown: 3, unfinished: 0, changed: 0 },
    messages: 18420,
    written: 0,
    bytes: 300_000_000,
    secrets: { count: 41, byKind: {}, byChat: [], first: [] },
    problems: { count: 1, first: [{ problem: "not JSON", file: "/s/a.jsonl", line: 7 }] },
    files: { kept: 3, bytes: 9_500_000, tooLarge: 2, otherType: 0, missing: 0, outside: 0 },
    memories: { new: 0, same: 0 },
    ...extra,
  };
}

type Call = { method: string; url: string; body?: any };

// jobs: the progress each GET of a job answers, in turn; the last repeats.
function fakeDesk(answers: { jobs?: JobProgress[]; records?: object[]; cancel?: JobProgress } = {}) {
  const calls: Call[] = [];
  let read = 0;
  let cancelled = false;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (url === "/api/imports/sources") return Response.json(sources);
    if (url === "/api/imports/records") return Response.json({ records: answers.records ?? [] });
    if (url === "/api/imports/check" || url === "/api/imports/start") return Response.json({ id: url.endsWith("start") ? "batch-1" : "check-1" });
    if (url.endsWith("/cancel")) cancelled = true;
    if (url.endsWith("/cancel")) return Response.json({ id: "batch-1", source: "claude-code", write: true, progress: answers.cancel });
    if (url.startsWith("/api/imports/jobs/")) {
      const list = answers.jobs ?? [progress()];
      const answer = cancelled ? answers.cancel : list[Math.min(read++, list.length - 1)];
      return Response.json({ id: url.split("/").at(-1), source: "claude-code", write: url.endsWith("batch-1"), progress: answer });
    }
    if (url.endsWith("/hide")) return Response.json({ batch: "batch-1", hidden: body.hidden, chats: 2 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return calls;
}

async function render() {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<ImportSection />));
  const find = (match: (node: any) => boolean) => {
    const found: any[] = [];
    const visit = (node: any) => {
      if (node.nodeType === 1 && match(node)) found.push(node);
      node.childNodes?.forEach(visit);
    };
    visit(dom.container);
    return found;
  };
  const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  const buttons = (text: string) => find((node) => node.tagName === "button" && node.textContent === text);
  // A click that starts a job answers at once; its progress is read just after.
  const click = async (text: string, at = 0) => {
    await act(async () => props(buttons(text)[at]).onClick({ preventDefault() {} }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  };
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, find, props, buttons, click, done };
}

test("the package adds Import to Settings", () => {
  const pkg = builtinPackages.find((each) => each.id === "import");
  expect(pkg?.slots?.["settings.section"]).toMatchObject({ render: ImportSection });
});

test("a found source shows its count and place; an export takes a path", async () => {
  fakeDesk();
  const ui = await render();
  expect(ui.text()).toContain("Claude Code · 241 chats · /home/me/.claude/projects");
  const inputs = ui.find((node) => node.tagName === "input" && ui.props(node)["aria-label"] === "Where ChatGPT export's chats are");
  expect(inputs).toHaveLength(1);
  expect(ui.buttons("Check")).toHaveLength(2);
  await ui.done();
});

test("the check's line counts what would come in, as the spec words it", () => {
  const line = checkLine(progress(), false);
  expect(line).toBe("212 new · 29 already here · 3 grew · 18,420 messages · 41 secrets will be replaced · 2 files too large · about 310 MB");
  expect(checkLine(progress({ secrets: { count: 1, byKind: {}, byChat: [], first: [] } }), true)).toContain("1 secret found, kept as written");
});

test("a file of saved memories alone can be imported, and says how many", async () => {
  const memoriesOnly = progress({ chats: { new: 0, same: 0, grown: 0, unfinished: 0, changed: 0 }, messages: 0, memories: { new: 2, same: 1 } });
  expect(checkLine(memoriesOnly, false)).toContain("0 messages · 2 memories new");
  fakeDesk({ jobs: [memoriesOnly, memoriesOnly] });
  const ui = await render();
  await ui.click("Check");
  await ui.click("Import 2 memories");
  expect(ui.text()).toContain("Imported 2 memories.");
  await ui.done();
});

test("Check posts the source and the typed path, then offers to import what is new", async () => {
  const calls = fakeDesk();
  const ui = await render();
  await act(async () => ui.props(ui.find((node) => node.tagName === "input" && ui.props(node)["aria-label"]?.startsWith("Where"))[0]).onChange({ target: { value: " /tmp/export.zip " } }));
  await ui.click("Check", 1);
  expect(calls.find((call) => call.url === "/api/imports/check")?.body).toEqual({ source: "chatgpt", path: "/tmp/export.zip" });
  expect(ui.text()).toContain("212 new · 29 already here");
  expect(ui.text()).toContain("/s/a.jsonl:7: not JSON");
  expect(ui.buttons("Import 215 chats")).toHaveLength(1);
  await ui.done();
});

test("Import shows a bar and Cancel while it writes, then what was left", async () => {
  const writing = progress({ status: "writing", written: 1204 });
  const calls = fakeDesk({ jobs: [progress(), writing], cancel: progress({ status: "cancelled", written: 1300 }) });
  const ui = await render();
  await ui.click("Check");
  // The second job read answers "writing", and the page waits a second before asking again.
  await ui.click("Import 215 chats");
  expect(calls.find((call) => call.url === "/api/imports/start")?.body).toEqual({ source: "claude-code" });
  expect(ui.text()).toContain("1,204 of 18,420 messages");
  await ui.click("Cancel");
  expect(calls.some((call) => call.method === "POST" && call.url === "/api/imports/jobs/batch-1/cancel")).toBe(true);
  expect(ui.text()).toContain("Cancelled after 1,300 messages.");
  await ui.done();
});

test("a finished import opens Imported, and Undo then Restore hide and show its batch", async () => {
  const calls = fakeDesk({ jobs: [progress(), progress()] });
  const ui = await render();
  await ui.click("Check");
  await ui.click("Import 215 chats");
  expect(ui.text()).toContain("Imported 215 chats.");
  expect(ui.find((node) => node.tagName === "a" && ui.props(node).href === "#imported")).toHaveLength(1);
  await ui.click("Undo");
  expect(calls.find((call) => call.url === "/api/imports/batches/batch-1/hide")?.body).toEqual({ hidden: true });
  expect(ui.text()).toContain("Undone");
  await ui.click("Restore");
  expect(calls.filter((call) => call.url.endsWith("/hide")).at(-1)?.body).toEqual({ hidden: false });
  await ui.done();
});

test("flag secrets only imports with the flag and lists each masked match", async () => {
  const first = [{ chat: "Deploy <script>", message: 2, kind: "Anthropic key", mask: "sk-ant-… (40)", replaced: false }];
  const flagged = progress({ secrets: { count: 1, byKind: {}, byChat: [], first } });
  const calls = fakeDesk({ jobs: [progress(), flagged] });
  const ui = await render();
  await ui.click("Check");
  await act(async () => ui.props(ui.find((node) => node.tagName === "input" && ui.props(node).type === "checkbox")[0]).onChange({ target: { checked: true } }));
  await ui.click("Import 215 chats");
  expect(calls.find((call) => call.url === "/api/imports/start")?.body).toEqual({ source: "claude-code", flagSecrets: true });
  expect(ui.text()).toContain("Deploy <script>, message 3: Anthropic key sk-ant-… (40)");
  expect(ui.find((node) => node.tagName === "script")).toHaveLength(0);
  await ui.done();
});

test("recent imports group records by batch, with Undo or Restore", async () => {
  const record = { thread: "r1", title: "a", source: "codex", id: "1", batch: "b1", model: "m", importedAt: "2026-12-18T10:00:00.000Z", messages: 3, hidden: false, archived: false };
  const records = [record, { ...record, thread: "r2" }, { ...record, thread: "r3", batch: "b0", source: "work-harness", importedAt: "2026-12-01T10:00:00.000Z", hidden: true }];
  const calls = fakeDesk({ records });
  const ui = await render();
  expect(ui.text()).toContain("Codex · 2 chats · Dec 18, 2026");
  expect(ui.text()).toContain("work-harness · 1 chat · Dec 1, 2026 · undone");
  await ui.click("Restore");
  expect(calls.find((call) => call.url === "/api/imports/batches/b0/hide")?.body).toEqual({ hidden: false });
  await ui.done();
});

test("the package names every built-in reader as the reader names itself, and anything else as itself", () => {
  for (const reader of builtinReaders) expect(sourceName(reader.id)).toBe(reader.name);
  expect(sourceName("work-harness")).toBe("work-harness");
  expect(sourceName("constructor")).toBe("constructor");
  expect(sourceName("community", [{ id: "community", name: "Community tool", confidence: "inferred" }])).toBe("Community tool");
});
