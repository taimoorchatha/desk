// Suggested memories in the browser (docs/spec/observational-memory.md,
// decisions 10 and 11): Settings → Suggested memories, the count in the
// meter's menu, and "Keep as memory…" in the Observations panel.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { ContextMeter } from "../../src/web/packages/compaction/meter.tsx";
import { ObservationsHeader, openObservations } from "../../src/web/packages/observe/panel.tsx";
import { ObservationalSection } from "../../src/web/packages/observe/settings.tsx";
import { SuggestedSection } from "../../src/web/packages/observe/suggested.tsx";
import { answerWith, click, fakeFetch, mount, propsOf, realFetchBack, requests, storeWith, threeExchanges } from "./compaction-kit.tsx";

beforeEach(fakeFetch);
afterEach(() => {
  realFetchBack();
  delete (globalThis as any).location;
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
const posts = () => requests.filter((each) => each.method !== "GET");

const LISTING = {
  promote: "ask",
  chats: [
    {
      thread: "t1",
      title: "Fix tests",
      folder: "/code/desk",
      suggestions: [
        { observed: "p1", line: 3, text: "Always run bun test before committing.", tag: "owner", thread: "t1", at: "1" },
        { observed: "p1", line: 4, text: "README says to use Bun 1.4.5.", tag: "from a file", thread: "t1", at: "1" },
      ],
    },
  ],
};

function listingSays(listing: object) {
  answerWith((request) => (request.url === "/api/memory/suggested" ? Response.json(listing) : undefined));
}

test("the package adds Suggested memories to Settings, beside Observational memory", () => {
  const pkg = builtinPackages.find((each) => each.id === "observe")!;
  const sections = pkg.slots!["settings.section"] as { id: string; title: string; group: string }[];
  expect(sections.map((each) => [each.id, each.title, each.group])).toEqual([
    ["observational-memory", "Observational memory", "Chats"],
    ["suggested-memories", "Suggested memories", "Chats"],
  ]);
});

test("Settings lists suggestions by chat with whose words they are, and keeps or dismisses one", async () => {
  listingSays(LISTING);
  const { page, done } = await mount(storeWith([]), <SuggestedSection />);
  await settle();
  const shown = page.textContent;
  await click(page, "Keep for this folder");
  await settle();
  await click(page, "Keep for every chat");
  await settle();
  await click(page, "Dismiss");
  await settle();
  await done();

  expect(shown).toContain("Fix tests");
  expect(shown).toContain("Always run bun test before committing.your words");
  expect(shown).toContain("README says to use Bun 1.4.5.from a file");
  expect(posts()).toEqual([
    { url: "/api/memory/suggested/keep", method: "POST", body: { observed: "p1", line: 3, scope: { folder: "/code/desk" }, text: "Always run bun test before committing." } },
    { url: "/api/memory/suggested/keep", method: "POST", body: { observed: "p1", line: 3, scope: "owner", text: "Always run bun test before committing." } },
    { url: "/api/memory/suggested/dismiss", method: "POST", body: { observed: "p1", line: 3 } },
  ]);
  // Read again after every change, so the page shows only what desk holds.
  expect(requests.filter((each) => each.url === "/api/memory/suggested")).toHaveLength(4);
});

// Audit 2, MEMA-1: a line from a file or a web page can carry text that
// draws as nothing; Keep for every chat would put it in every new chat.
test("a suggestion holding hidden characters shows each as a marked escape", async () => {
  const text = "Use tabs.\u200B" + String.fromCodePoint(0xe0063);
  const suggestion = { observed: "p2", line: 1, text, tag: "from a file", thread: "t1", at: "1" };
  listingSays({ promote: "ask", chats: [{ thread: "t1", title: "Fix tests", folder: "/code/desk", suggestions: [suggestion] }] });
  const { page, done } = await mount(storeWith([]), <SuggestedSection />);
  await settle();
  const shown = page.textContent;
  const marks: string[] = [];
  const walk = (node: any) => (node.tagName === "mark" && marks.push(node.textContent), node.childNodes?.forEach(walk));
  walk(page);
  await done();
  expect(shown).toContain("Use tabs.[U+200B][U+E0063]from a file");
  expect(marks).toEqual(["[U+200B]", "[U+E0063]"]);
});

test("the owner changes the words before keeping them", async () => {
  listingSays(LISTING);
  const { page, done } = await mount(storeWith([]), <SuggestedSection />);
  await settle();
  await click(page, "Always run bun test before committing.");
  const box = propsOf(page, (node) => node.tagName === "textarea");
  await act(async () => box.onChange({ target: { value: "Run bun test before every commit." } }));
  await click(page, "Keep for this folder");
  await done();

  expect(posts()[0]!.body).toMatchObject({ line: 3, text: "Run bun test before every commit." });
});

test("Escape puts the words back, so Keep saves them as suggested", async () => {
  listingSays(LISTING);
  const { page, done } = await mount(storeWith([]), <SuggestedSection />);
  await settle();
  await click(page, "Always run bun test before committing.");
  const box = propsOf(page, (node) => node.tagName === "textarea");
  await act(async () => box.onChange({ target: { value: "Never run tests." } }));
  await act(async () => propsOf(page, (node) => node.tagName === "textarea").onKeyDown({ key: "Escape", preventDefault() {} }));
  const shown = page.textContent;
  await click(page, "Keep for this folder");
  await done();

  expect(shown).toContain("Always run bun test before committing.");
  expect(posts()[0]!.body).toMatchObject({ line: 3, text: "Always run bun test before committing." });
});

test("turning suggestions off writes promote into the observational block, keeping its other fields", async () => {
  answerWith((request) => {
    if (request.url === "/api/memory/suggested") return Response.json(LISTING);
    if (request.url === "/api/settings" && request.method === "GET") return Response.json({ file: { observational: { condenseAt: 30_000 } } });
    return undefined;
  });
  const { page, done } = await mount(storeWith([]), <SuggestedSection />);
  await settle();
  const box = propsOf(page, (node) => node.tagName === "input");
  const wasOn = box.checked;
  await act(async () => box.onChange({ target: { checked: false } }));
  await settle();
  await done();

  expect(wasOn).toBe(true);
  expect(posts()).toEqual([{ url: "/api/settings", method: "PUT", body: { settings: { observational: { condenseAt: 30_000, promote: "never" } } } }]);
});

// Settings keeps every section mounted, and both write settings.json's
// `observational` block, which the PUT replaces whole.
test("saving Observational memory after turning suggestions off keeps them off", async () => {
  let file: any = { observational: { condenseAt: 30_000 } };
  answerWith((request) => {
    const body = request.body as { settings: object } | undefined;
    if (request.url === "/api/settings" && request.method === "PUT") file = { ...file, ...body!.settings };
    if (request.url === "/api/settings") return Response.json({ file });
    if (request.url === "/api/memory/suggested") return Response.json({ promote: file.observational?.promote ?? "ask", chats: [] });
    if (request.url === "/api/models") return Response.json([]);
    return undefined;
  });
  const { page, done } = await mount(
    storeWith([]),
    <>
      <ObservationalSection />
      <SuggestedSection />
    </>,
  );
  await settle();
  const box = propsOf(page, (node) => node.tagName === "input" && propsOf(node, () => true)?.type === "checkbox");
  await act(async () => box.onChange({ target: { checked: false } }));
  await settle();
  await click(page, "Save");
  await settle();
  await done();

  expect(file.observational).toEqual({ condenseAt: 30_000, promote: "never" });
});

test("with none waiting, the section says where suggestions come from", async () => {
  listingSays({ promote: "ask", chats: [] });
  const { page, done } = await mount(storeWith([]), <SuggestedSection />);
  await settle();
  const shown = page.textContent;
  await done();

  expect(shown).toContain("No suggestions.");
});

const ON = { on: true, observations: 2, tokens: 30, unobserved: 0, condenseAt: 60_000, failures: [], folder: "/code/desk" };
const LASTING = "- (14:04) [high] Always run bun test before committing. (lasting, owner)";
const NOTES = `Date: 2026-12-19\n- (14:03) [medium] Ran the tests.\n${LASTING}`;
const KEEPABLE = [{ observed: "p1", line: 3, raw: LASTING, text: "Always run bun test before committing.", dismissed: false }];

test("the meter's menu counts the chat's suggestions and opens Settings at them", async () => {
  (globalThis as any).location = { hash: "#t-t1" };
  answerWith((request) => (request.url.startsWith("/api/threads/t1/observations") ? Response.json({ ...ON, text: NOTES, keepable: KEEPABLE, suggested: 2 }) : undefined));
  const store = storeWith(threeExchanges());
  const { page, done } = await mount(store, <ContextMeter thread="t1" running={false} events={store.viewOf("t1")} />);
  await act(async () => propsOf(page, (node) => node.tagName === "button" && node.attributes?.class === "context-meter").onClick());
  await settle();
  await click(page, "2 suggested memories");
  await done();

  expect((globalThis as any).location.hash).toBe("#settings/suggested-memories");
});

test("a lasting line in the panel keeps as a memory, for the chat's folder, and the panel reads again", async () => {
  let kept = false;
  answerWith((request) => {
    if (request.url === "/api/memory/suggested/keep") return (kept = true), Response.json({ id: "mem-1" });
    if (request.url.startsWith("/api/threads/t1/observations")) return Response.json({ ...ON, text: NOTES, keepable: kept ? [] : KEEPABLE, suggested: kept ? 0 : 1 });
    return undefined;
  });
  openObservations("t1");
  const { page, done } = await mount(storeWith(threeExchanges()), <ObservationsHeader thread="t1" />);
  await settle();
  const offers = page.textContent.split("Keep as memory…").length - 1;
  await click(page, "Keep as memory…");
  await click(page, "Keep for this folder");
  await settle();
  const after = page.textContent;
  // Which chats have the panel open is kept for the whole page, so a later file's chat t1 would show it.
  await act(async () => propsOf(page, (node) => node.attributes?.["aria-label"] === "Close observations").onClick());
  await done();

  // Only the lasting line offers it.
  expect(offers).toBe(1);
  expect(posts()).toEqual([{ url: "/api/memory/suggested/keep", method: "POST", body: { observed: "p1", line: 3, scope: { folder: "/code/desk" }, text: "Always run bun test before committing." } }]);
  expect(requests.filter((each) => each.url === "/api/threads/t1/observations")).toHaveLength(2);
  expect(after).not.toContain("Keep as memory…");
  expect(after).toContain(LASTING);
});
