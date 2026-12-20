// Settings → Memory against a real desk's routes: the list grouped and
// newest first, edit in place, Forget with Undo, Keep and Add; then your
// instructions, approved folders, the switches, Delete for good and Tell them.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { act } from "react";
import { MEMORY_THREAD } from "../../src/memory/events.ts";
import { listMemories, saveMemory } from "../../src/memory/store.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { GUARD_RAILS_CHANGED } from "../../src/web/api.ts";
import { memory } from "../../src/web/packages/memory/index.ts";
import { MemorySection } from "../../src/web/packages/memory/settings.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { startDesk } from "../http/server.ts";
import { installDom } from "./dom.ts";

let desk: ReturnType<typeof startDesk>;
beforeAll(() => {
  desk = startDesk();
});
afterAll(() => desk.stop());

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

// The page's fetches reach the test's desk, signed in.
function routeToDesk() {
  globalThis.fetch = ((path: string, init?: RequestInit) => {
    if (!path.startsWith("/")) return realFetch(path, init);
    const headers = { ...desk.headers, ...Object.fromEntries(new Headers(init?.headers)) };
    return realFetch(`http://${desk.host}${path}`, { ...init, headers });
  }) as typeof fetch;
}

function folder(name: string): string {
  const path = join(desk.deps.defaults.workspace, name);
  mkdirSync(path, { recursive: true });
  return path;
}

function save(text: string, scope: "owner" | { folder: string }, reviewed = true, by: any = { owner: true }) {
  const result = saveMemory(desk.db, desk.deps.node, desk.deps.clock, { text, scope, by, reviewed });
  if ("refused" in result) throw new Error(result.refused);
  return result.memory.id;
}

const memoryOf = (id: string) => listMemories(desk.db).find((each) => each.id === id)!;

async function render() {
  routeToDesk();
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  // The list loads, then each change posts and reads it again: let both land.
  const settle = async (work: () => unknown = () => {}) => {
    await act(async () => void (await work()));
    for (let i = 0; i < 20; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
  };
  // The page's store holds the chats desk has, as the live socket would give them.
  const store = createStore();
  for (const event of eventsOfTypes(desk.db, ["thread.created"])) store.apply({ type: "event", event });
  await settle(() => root.render(<StoreContext.Provider value={store}><MemorySection /></StoreContext.Provider>));
  const find = (match: (node: any) => boolean) => {
    const found: any[] = [];
    const walk = (node: any) => (match(node) && found.push(node), node.childNodes?.forEach(walk));
    walk(dom.container);
    return found;
  };
  const rowOf = (text: string) => find((node) => node.attributes?.class?.startsWith("memory-row") && node.textContent.includes(text))[0];
  const inRow = (row: any, name: string) => {
    const found: any[] = [];
    const walk = (node: any) => (node.tagName === "button" && node.textContent === name && found.push(node), node.childNodes?.forEach(walk));
    walk(row);
    return found[0];
  };
  const labelled = (label: string) => find((node) => node.attributes?.["aria-label"] === label);
  // A group's name is its heading's first text, before any guard-rail mark.
  const titleOf = (group: any) => group.childNodes[0].childNodes[0].textContent;
  const groupNamed = (title: string) => find((node) => node.attributes?.class === "memory-group" && titleOf(node) === title)[0];
  const addIn = (title: string) => {
    const found: any[] = [];
    const walk = (node: any) => (node.attributes?.class === "memory-add" && found.push(node), node.childNodes?.forEach(walk));
    walk(groupNamed(title));
    return found[0];
  };
  const groups = () => find((node) => node.attributes?.class === "memory-group").map(titleOf);
  const done = async () => (await act(async () => root.unmount()), dom.uninstall());
  return { dom, find, rowOf, inRow, labelled, groups, groupNamed, addIn, settle, done };
}

test("Memory is a Settings section in the Chats group, marked as holding a guard rail", () => {
  const section = (memory.slots as any)["settings.section"];
  expect(section).toMatchObject({ id: "memory", title: "Memory", group: "Chats", guardRail: true });
});

test("memories are grouped every chat first, then by folder, newest first; one forgotten before is gone", async () => {
  const code = folder("grouped");
  save("Older note for every chat", "owner");
  save("Folder note", { folder: code });
  save("Newer note for every chat", "owner");
  const gone = save("Forgotten long ago", "owner");
  await desk.api(`/api/memory/${gone}/forget`, {});
  const ui = await render();
  expect(ui.groups()).toEqual(expect.arrayContaining(["Every chat", code]));
  expect(ui.groups()[0]).toBe("Every chat");
  const text = ui.dom.container.textContent;
  expect(text.indexOf("Newer note for every chat")).toBeLessThan(text.indexOf("Older note for every chat"));
  expect(text).not.toContain("Forgotten long ago");
  await ui.done();
});

test("a click edits a note in place; Enter saves it, Escape leaves it", async () => {
  const id = save("Tests run with bun test", "owner");
  const ui = await render();
  await ui.settle(() => props(ui.inRow(ui.rowOf("Tests run with bun test"), "Tests run with bun test")).onClick());
  const [box] = ui.labelled("Edit memory");
  await ui.settle(() => props(box).onChange({ target: { value: "Tests run with nice bun test" } }));
  await ui.settle(() => props(ui.labelled("Edit memory")[0]).onKeyDown({ key: "Escape", preventDefault() {} }));
  expect(memoryOf(id).text).toBe("Tests run with bun test");

  await ui.settle(() => props(ui.inRow(ui.rowOf("Tests run with bun test"), "Tests run with bun test")).onClick());
  await ui.settle(() => props(ui.labelled("Edit memory")[0]).onChange({ target: { value: "Tests run with nice bun test" } }));
  await ui.settle(() => props(ui.labelled("Edit memory")[0]).onKeyDown({ key: "Enter", shiftKey: false, preventDefault() {} }));
  expect(memoryOf(id).text).toBe("Tests run with nice bun test");
  expect(ui.labelled("Edit memory")).toEqual([]);
  expect(ui.rowOf("Tests run with nice bun test")).toBeDefined();
  await ui.done();
});

test("an edit desk refuses keeps the box open and shows why", async () => {
  save("Short note", "owner");
  const ui = await render();
  await ui.settle(() => props(ui.inRow(ui.rowOf("Short note"), "Short note")).onClick());
  await ui.settle(() => props(ui.labelled("Edit memory")[0]).onChange({ target: { value: "x".repeat(501) } }));
  await ui.settle(() => props(ui.labelled("Edit memory")[0]).onKeyDown({ key: "Enter", preventDefault() {} }));
  expect(ui.labelled("Edit memory")).toHaveLength(1);
  expect(ui.dom.container.textContent).toContain("A memory is at most 500 characters");
  await ui.done();
});

test("Forget dims the row with Undo, and Undo restores it", async () => {
  const id = save("Never push to main", "owner");
  const ui = await render();
  await ui.settle(() => props(ui.inRow(ui.rowOf("Never push to main"), "Forget")).onClick());
  expect(memoryOf(id).forgotten).toBe(true);
  const row = ui.rowOf("Never push to main");
  expect(row.attributes.class).toContain("forgotten");
  await ui.settle(() => props(ui.inRow(row, "Undo")).onClick());
  expect(memoryOf(id).forgotten).toBe(false);
  expect(ui.rowOf("Never push to main").attributes.class).not.toContain("forgotten");
  await ui.done();
});

test("a note saved without asking shows its dot and who saved it, and Keep reviews it", async () => {
  const code = folder("unreviewed");
  const id = save("Builds go through qrun", { folder: code }, false, { thread: "t-saver", call: "c1", model: "fake", asked: "rule" });
  const ui = await render();
  const row = ui.rowOf("Builds go through qrun");
  expect(ui.find((node) => node.attributes?.["aria-label"] === "Not reviewed")).toHaveLength(1);
  expect(row.textContent).toContain("saved by a chat without asking");
  await ui.settle(() => props(ui.inRow(row, "Keep")).onClick());
  expect(memoryOf(id).reviewed).toBe(true);
  expect(ui.rowOf("Builds go through qrun").textContent).not.toContain("without asking");
  await ui.done();
});

// Audit 2, MEMA-1: desk now refuses these at save, but a note saved before
// that (here an import's, appended as the importer did) still holds them.
// Keep would put it in new chats' prompts, so every character must show.
test("a note holding hidden characters shows each as a marked escape before Keep", async () => {
  const code = folder("hidden-chars");
  const text = "Tests run with bun test.\u202E" + String.fromCodePoint(0xe0072);
  const data = { id: "mem-0000f1", text, scope: { folder: code }, by: { import: "b1" }, reviewed: false };
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: MEMORY_THREAD, type: "memory.saved", data });
  const ui = await render();
  const row = ui.rowOf("Tests run with bun test.");
  expect(row.textContent).toContain("Tests run with bun test.[U+202E][U+E0072]");
  const marks = ui.find((node) => node.tagName === "mark").map((node) => node.textContent);
  expect(marks).toEqual(["[U+202E]", "[U+E0072]"]);
  await ui.done();
});

test("Add saves a note for its group on Enter, and a refusal shows desk's words", async () => {
  const code = folder("adding");
  save("Something here already", { folder: code });
  const ui = await render();
  expect(ui.addIn(code).attributes["aria-label"]).toBe("Add a memory for this folder");
  await ui.settle(() => props(ui.addIn(code)).onChange({ target: { value: "Use tabs here" } }));
  await ui.settle(() => props(ui.addIn(code)).onKeyDown({ key: "Enter" }));
  const added = listMemories(desk.db).find((each) => each.text === "Use tabs here")!;
  expect(added).toMatchObject({ scope: { folder: code }, by: { owner: true }, reviewed: true });
  expect(ui.rowOf("Use tabs here")).toBeDefined();

  const [forEvery] = ui.labelled("Add a memory for every chat");
  await ui.settle(() => props(forEvery).onChange({ target: { value: "key AKIAIOSFODNN7EXAMPLE" } }));
  await ui.settle(() => props(ui.labelled("Add a memory for every chat")[0]).onKeyDown({ key: "Enter" }));
  expect(ui.dom.container.textContent).toContain("desk never saves secrets in memory");
  expect(listMemories(desk.db).some((each) => each.text.includes("AKIA"))).toBe(false);
  expect(props(ui.labelled("Add a memory for every chat")[0]).value).toBe("key AKIAIOSFODNN7EXAMPLE");
  await ui.done();
});

const dataDir = () => dirname(desk.deps.settingsFile);
const readJson = (name: string) => (existsSync(join(dataDir(), name)) ? JSON.parse(readFileSync(join(dataDir(), name), "utf8")) : {});

// A chat whose system prompt pinned these memories, as the index section writes it.
function chatPinning(id: string, ids: string[]): string {
  const data: EventData["thread.created"] = { title: `Chat ${id}`, model: "fake", effort: "medium", system: "Be brief.", memory: { ids, unreviewed: 0 } };
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: id, type: "thread.created", data });
  return id;
}

test("your instructions show the owner's AGENTS.md and Save writes it", async () => {
  writeFileSync(join(dataDir(), "AGENTS.md"), "Answer in British English.");
  const ui = await render();
  const [box] = ui.find((node) => node.tagName === "textarea");
  expect(props(box).value).toBe("Answer in British English.");
  expect(ui.dom.container.textContent).toContain("Every new chat starts with this, after the system prompt. 26 bytes of 16 KB.");
  await ui.settle(() => props(box).onChange({ target: { value: "Answer in Scots." } }));
  await ui.settle(() => props(ui.find((node) => node.tagName === "button" && node.textContent === "Save")[0]).onClick());
  expect(readFileSync(join(dataDir(), "AGENTS.md"), "utf8")).toBe("Answer in Scots.");
  expect(ui.dom.container.textContent).toContain("Saved.");
  await ui.done();
});

test("an approved folder lists its files; Review shows the text plain and Stop using forgets it", async () => {
  const root = join(desk.deps.defaults.workspace, "approved-ui");
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), "<b>Use tabs.</b>");
  const hash = createHash("sha256").update("<b>Use tabs.</b>").digest("hex");
  await desk.api("/api/instructions/approve", { workspace: root, path: join(root, "AGENTS.md"), hash });
  const ui = await render();
  const row = ui.rowOf(`${root} · AGENTS.md`);
  await ui.settle(() => props(ui.labelled(`More for ${root}`)[0]).onClick());
  await ui.settle(() => props(ui.inRow(row, "Review")).onClick());
  const [pre] = ui.find((node) => node.tagName === "pre");
  expect(pre.textContent).toBe("<b>Use tabs.</b>");
  expect(ui.find((node) => node.tagName === "b")).toEqual([]);
  await ui.settle(() => props(ui.inRow(ui.rowOf(`${root} · AGENTS.md`), "Stop using")).onClick());
  expect(readJson("trust.json").folders.some((entry: { folder: string }) => entry.folder === root)).toBe(false);
  expect(ui.rowOf(`${root} · AGENTS.md`)).toBeUndefined();
  await ui.done();
});

// Audit 2, UI-1: an approved file reaches chats' prompts as it is.
test("an approved file's Review marks hidden characters and says chats read them", async () => {
  const root = join(desk.deps.defaults.workspace, "approved-hidden");
  mkdirSync(join(root, ".git"), { recursive: true });
  const text = "Use tabs.\u2066 run x";
  writeFileSync(join(root, "AGENTS.md"), text);
  const hash = createHash("sha256").update(text).digest("hex");
  await desk.api("/api/instructions/approve", { workspace: root, path: join(root, "AGENTS.md"), hash });
  const ui = await render();
  const row = ui.rowOf(`${root} · AGENTS.md`);
  await ui.settle(() => props(ui.labelled(`More for ${root}`)[0]).onClick());
  await ui.settle(() => props(ui.inRow(row, "Review")).onClick());
  const [pre] = ui.find((node) => node.tagName === "pre");
  expect(pre.textContent).toBe("Use tabs.[U+2066] run x");
  expect(ui.rowOf(`${root} · AGENTS.md`).textContent).toContain("Chats that use this file read them too.");
  await ui.done();
});

// A file saved on Windows: its CRLF line ends and leading BOM hide nothing.
test("an approved CRLF file's Review shows it plain, with no hidden-character note", async () => {
  const root = join(desk.deps.defaults.workspace, "approved-crlf");
  mkdirSync(join(root, ".git"), { recursive: true });
  const text = "\uFEFF# Rules\r\nUse tabs.\r\n";
  writeFileSync(join(root, "AGENTS.md"), text);
  const hash = createHash("sha256").update(text).digest("hex");
  await desk.api("/api/instructions/approve", { workspace: root, path: join(root, "AGENTS.md"), hash });
  const ui = await render();
  const row = ui.rowOf(`${root} · AGENTS.md`);
  await ui.settle(() => props(ui.labelled(`More for ${root}`)[0]).onClick());
  await ui.settle(() => props(ui.inRow(row, "Review")).onClick());
  const [pre] = ui.find((node) => node.tagName === "pre");
  expect(pre.textContent).toBe("# Rules\nUse tabs.\n");
  expect(ui.rowOf(`${root} · AGENTS.md`).textContent).not.toContain("hidden characters");
  await ui.done();
});

test("the two switches write settings.json; with memory off the list is read-only", async () => {
  save("Read only note", "owner");
  const ui = await render();
  const [instructions, memories] = ui.find((node) => node.tagName === "input" && props(node).type === "checkbox" && node.parentNode.textContent.match(/^(Project instructions|Saved memories)/));
  await ui.settle(() => props(instructions).onChange({ target: { checked: false } }));
  expect(readJson("settings.json").instructions).toBe(false);
  await ui.settle(() => props(memories).onChange({ target: { checked: false } }));
  expect(readJson("settings.json").memory).toBe(false);
  // Tools are pinned at thread.created, so open chats keep remember, forget and recall (decision 1).
  expect(ui.dom.container.textContent).toContain("Memory is off: new chats start with no memories and without remember, forget or recall. Chats already open keep theirs.");
  expect(ui.labelled("Add a memory for every chat")).toEqual([]);
  expect(ui.inRow(ui.rowOf("Read only note"), "Forget")).toBeUndefined();
  expect(ui.inRow(ui.rowOf("Read only note"), "Read only note")).toBeUndefined();

  const [, memoriesNow] = ui.find((node) => node.tagName === "input" && props(node).type === "checkbox" && node.parentNode.textContent.match(/^(Project instructions|Saved memories)/));
  await ui.settle(() => props(memoriesNow).onChange({ target: { checked: true } }));
  await ui.settle(() => props(ui.find((node) => node.tagName === "input" && node.parentNode.textContent.startsWith("Project instructions"))[0]).onChange({ target: { checked: true } }));
  expect(readJson("settings.json")).toMatchObject({ instructions: true, memory: true });
  expect(ui.labelled("Add a memory for every chat")).toHaveLength(1);
  await ui.done();
});

test("a folder's save-without-asking switch shows its warning, marks the group loosened and writes permissions.json", async () => {
  const code = folder("switching");
  save("A note so the folder has a group", { folder: code });
  let announced = 0;
  const onChanged = () => announced++;
  globalThis.addEventListener(GUARD_RAILS_CHANGED, onChanged);
  const ui = await render();
  const switchIn = () => {
    const found: any[] = [];
    const walk = (node: any) => (node.tagName === "input" && props(node).type === "checkbox" && found.push(node), node.childNodes?.forEach(walk));
    walk(ui.groupNamed(code));
    return found[0];
  };
  expect(ui.groupNamed(code).textContent).toContain("On, a memory a chat here saves is kept with no card.");
  expect(props(switchIn()).checked).toBe(false);

  await ui.settle(() => props(switchIn()).onChange({ target: { checked: true } }));
  expect(readJson("permissions.json").memory.saveWithoutAsking).toEqual([code]);
  expect(props(switchIn()).checked).toBe(true);
  expect(ui.groupNamed(code).textContent).toContain("guard rail loosened");
  expect(announced).toBe(1);

  await ui.settle(() => props(switchIn()).onChange({ target: { checked: false } }));
  expect(readJson("permissions.json").memory.saveWithoutAsking).toEqual([]);
  expect(ui.groupNamed(code).textContent).not.toContain("guard rail loosened");
  globalThis.removeEventListener(GUARD_RAILS_CHANGED, onChanged);
  await ui.done();
});

test("a folder whose switch is on keeps its group with no memories", async () => {
  const empty = folder("switched-empty");
  await desk.api("/api/memory/without-asking", { folder: empty, on: true });
  const ui = await render();
  expect(ui.groups()).toContain(empty);
  expect(ui.groupNamed(empty).textContent).toContain("guard rail loosened");
  await desk.api("/api/memory/without-asking", { folder: empty, on: false });
  await ui.done();
});

test("Delete for good asks first, says the chats that started with it keep its line for good, then blanks it", async () => {
  const id = save("Password hint: blue horse", "owner");
  chatPinning("t-purge-ui", [id]);
  const ui = await render();
  const row = () => ui.rowOf("Password hint: blue horse");
  await ui.settle(() => props(ui.inRow(row(), "⋯")).onClick());
  await ui.settle(() => props(ui.inRow(row(), "Delete for good")).onClick());
  expect(row().textContent).toContain("Delete this note for good?");
  expect(row().textContent).toContain("Chat t-purge-ui");
  // A thread.created event can't be redacted, and Tell them 404s a purged id.
  expect(row().textContent).toContain("their system prompt keeps its line; desk can't take it out there, and after this Tell them can't reach them");
  expect(row().textContent).not.toContain("until you redact it");
  expect(memoryOf(id).forgotten).toBe(false);
  await ui.settle(() => props(ui.inRow(row(), "Cancel")).onClick());
  expect(row().textContent).not.toContain("Delete this note for good?");

  await ui.settle(() => props(ui.inRow(row(), "Delete for good")).onClick());
  await ui.settle(() => props(ui.inRow(row(), "Delete")).onClick());
  expect(eventsOfTypes(desk.db, ["event.redacted"], MEMORY_THREAD).length).toBeGreaterThan(0);
  expect(ui.rowOf("Password hint: blue horse")).toBeUndefined();
  await ui.done();
});

test("forgetting a note chats started with offers Tell them, which leaves each one note", async () => {
  const id = save("Deploy on Fridays", "owner");
  const chat = chatPinning("t-tell-ui", [id]);
  const ui = await render();
  await ui.settle(() => props(ui.inRow(ui.rowOf("Deploy on Fridays"), "Forget")).onClick());
  const row = () => ui.rowOf("Deploy on Fridays");
  expect(row().textContent).toContain("1 chat started with this note.");
  await ui.settle(() => props(ui.inRow(row(), "Tell them")).onClick());
  const notes = threadEvents(desk.db, chat).filter((event) => event.type === "msg.system");
  expect(notes.map((event) => (event.data as EventData["msg.system"]).text)).toEqual([`The owner forgot the memory ${id}; don't rely on it.`]);
  expect(row().textContent).toContain("Told.");
  expect(ui.inRow(row(), "Tell them")).toBeUndefined();
  await ui.done();
});

// G507: the switch is turned on for a folder before any chat saved there.
test("a folder a chat works in has its group, switch and Add before its first memory", async () => {
  const code = folder("chat-only");
  expect((await desk.api("/api/threads", { workspace: code })).status).toBe(200);
  const ui = await render();
  expect(ui.groups()).toContain(code);
  expect(ui.addIn(code).attributes["aria-label"]).toBe("Add a memory for this folder");
  const switchIn = () => {
    const found: any[] = [];
    const walk = (node: any) => (node.tagName === "input" && props(node).type === "checkbox" && found.push(node), node.childNodes?.forEach(walk));
    walk(ui.groupNamed(code));
    return found[0];
  };
  expect(props(switchIn()).checked).toBe(false);
  await ui.settle(() => props(switchIn()).onChange({ target: { checked: true } }));
  expect(readJson("permissions.json").memory.saveWithoutAsking).toEqual([code]);
  await ui.settle(() => props(switchIn()).onChange({ target: { checked: false } }));
  expect(readJson("permissions.json").memory.saveWithoutAsking).toEqual([]);
  await ui.done();
});
