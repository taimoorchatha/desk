// Observational memory in the browser (docs/spec/observational-memory.md,
// decision 11): the meter's hover line and menu, the divider's words, the
// Observations panel, the Settings rows and desk_help's note.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { activeNotes, builtinNotes } from "../../src/awareness/notes.ts";
import type { StoredEvent } from "../../src/types.ts";
import { refreshModels } from "../../src/web/models.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { ContextMeter } from "../../src/web/packages/compaction/meter.tsx";
import { LongChatsSection } from "../../src/web/packages/compaction/settings.tsx";
import { ObservationsHeader } from "../../src/web/packages/observe/panel.tsx";
import { ObservationalSection } from "../../src/web/packages/observe/settings.tsx";
import { putBack, Slot, unregister } from "../../src/web/slots.tsx";
import { StoreContext } from "../../src/web/store.ts";
import { answerWith, click, event, fakeFetch, mount, propsOf, realFetchBack, requests, storeWith, threeExchanges } from "./compaction-kit.tsx";
import { emptyModelLists } from "./models-kit.ts";

beforeEach(fakeFetch);
afterEach(realFetchBack);
afterAll(emptyModelLists);

const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
const text = (value: string) => [{ type: "text", text: value, citations: null }];
const pass = (from: string | null, through: string, lines: string) => event("om.observed", { from, through, model: "m", content: text(lines), usage, tokens: 100 });

// What the route answers, unless a test says otherwise.
const OFF = { on: false, text: "", observations: 0, tokens: 0, unobserved: 0, condenseAt: 60_000, failures: [], keepable: [], suggested: 0 };
const ON = { on: true, text: "Date: 2026-12-19\n- (14:03) [high] <b>Owner</b> wants short commits.", observations: 1, tokens: 18, unobserved: 18_000, condenseAt: 60_000, failures: [], keepable: [], suggested: 0 };
function routeSays(...answers: object[]) {
  let call = 0;
  answerWith((request) => {
    if (!request.url.startsWith("/api/threads/t1/observations")) return undefined;
    const answer = answers[Math.min(call, answers.length - 1)]!;
    call += 1;
    return Response.json(answer);
  });
}

const openMenu = (page: any) => act(async () => propsOf(page, (node) => node.tagName === "button" && node.attributes?.class === "context-meter").onClick());
// Every element under `root` that `match` picks, in document order.
function all(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => (match(node) && found.push(node), node.childNodes?.forEach(walk));
  walk(root);
  return found;
}
const tagged = (tag: string) => (node: any) => node.tagName === tag;
const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("the package plugs into compaction as a flavour, the chat header, Settings and the redaction card", () => {
  const pkg = builtinPackages.find((each) => each.id === "observe")!;
  const flavour = pkg.slots!["compaction.flavour"] as Record<string, unknown>;
  expect([flavour.id, flavour.label]).toEqual(["observational", "Observational memory"]);
  expect(Object.keys(pkg.slots!).sort()).toEqual(["chat.header", "compaction.flavour", "redact.card", "settings.section"]);
});

test("the meter's hover counts the chat's observations and their size, and says nothing without them", () => {
  const events = threeExchanges();
  const withNotes = [...events, pass(null, "q1", "Date: 2026-12-19\n- (14:03) [high] One.\n- (14:04) [done] Two.\nCurrent task: three.")];
  const hover = (list: StoredEvent[]) => renderToStaticMarkup(<ContextMeter thread="t1" running={false} events={list} />);

  expect(hover(withNotes)).toContain("Observational memory: 2 observations (");
  expect(hover(events)).not.toContain("Observational memory");
});

// The Composer re-renders the meter on every keystroke, and the page's events
// array stays the same between them: folding the whole log each time made a
// keystroke's cost grow with the chat's history.
test("re-rendering the meter with the same events doesn't fold the log again", () => {
  const notes = pass(null, "q1", "- (14:03) [high] One.");
  let reads = 0;
  const data = notes.data;
  Object.defineProperty(notes, "data", { get: () => (reads++, data) });
  const events = [...threeExchanges(), notes];
  const hover = () => renderToStaticMarkup(<ContextMeter thread="t1" running={false} events={events} />);

  expect(hover()).toContain("Observational memory: 1 observation (");
  const afterFirst = reads;
  expect(hover()).toContain("Observational memory: 1 observation (");

  expect(afterFirst).toBeGreaterThan(0);
  expect(reads).toBe(afterFirst);
});

test("the divider says what observational memory did, and when a chat set to it got a summary", () => {
  const compacted = (extra: object) =>
    event("context.compacted", { how: "desk", by: "auto", through: "q3", model: "m", content: text("notes"), stopReason: "end_turn", usage, tokens: { before: 65_000, after: 9_000 }, ...extra });
  const rows = (events: StoredEvent[]) => {
    const store = storeWith(events);
    const view = store.viewOf("t1");
    return view.map((each) => renderToStaticMarkup(<StoreContext.Provider value={store}><Slot name="message.renderer" keyedBy={each.type} props={{ event: each, events: view, store }} /></StoreContext.Provider>)).join("\n");
  };

  expect(rows([...threeExchanges(), compacted({ flavour: "observational" })])).toContain("Condensed into observations · 65k → ≈9k tokens · auto");
  expect(rows([...threeExchanges(), compacted({ flavour: "observational", percent: 40 })])).toContain("Compacted the oldest 40% into observations");
  const chose = () => event("compaction.chat_set", { flavour: "observational" });
  expect(rows([...threeExchanges(), chose(), compacted({})])).toContain("Condensed with a summary, not observations");
  expect(rows([...threeExchanges(), compacted({})])).toContain("Compacted · 65k");
});

test("the meter's menu turns it on for this chat, then shows its status and opens the panel", async () => {
  routeSays(OFF, ON);
  const store = storeWith(threeExchanges());
  const { page, done } = await mount(store, <><ObservationsHeader thread="t1" /><ContextMeter thread="t1" running={false} events={store.viewOf("t1")} /></>);
  await openMenu(page);
  await settle();
  const before = page.textContent;
  await click(page, "Observational memory for this chat: off");
  await settle();
  const after = page.textContent;
  await click(page, "Observations");
  await settle();
  const [panel] = all(page, (node) => node.attributes?.class === "observations-panel");
  const shown = panel?.textContent ?? "";
  const bold = all(panel, tagged("b"));
  await done();

  expect(before).not.toContain("Condenses at");
  expect(requests.find((each) => each.method === "POST")).toEqual({ url: "/api/threads/t1/compaction", method: "POST", body: { flavour: "observational" } });
  expect(after).toContain("Observational memory for this chat: on");
  expect(after).toContain("1 observation (18 tokens); 18k tokens not observed yet. Condenses at 60k word-for-word tokens.");
  expect(shown).toContain("[high] <b>Owner</b> wants short commits.");
  // The notes are text: a tag in them is never markup.
  expect(bold).toEqual([]);
});

test("the panel says why the observer is failing, and closes", async () => {
  routeSays({ ...ON, failing: "the model is overloaded" });
  const store = storeWith(threeExchanges());
  const { openObservations } = await import("../../src/web/packages/observe/panel.tsx");
  openObservations("t1");
  const { page, done } = await mount(store, <ObservationsHeader thread="t1" />);
  await settle();
  const said = page.textContent;
  await act(async () => propsOf(page, (node) => node.attributes?.["aria-label"] === "Close observations").onClick());
  const closed = page.textContent;
  await done();

  expect(said).toContain("The observer is failing: the model is overloaded");
  expect(closed).toBe("");
});

test("Long chats offers observational memory only while the package is on", async () => {
  answerWith((request) => (request.url === "/api/settings" ? Response.json({ file: {} }) : undefined));
  const options = async () => {
    const { page, done } = await mount(storeWith([]), <LongChatsSection />);
    await settle();
    const labels = all(page, tagged("option")).map((option: any) => option.textContent);
    await done();
    return labels;
  };

  const on = await options();
  const pkg = builtinPackages.find((each) => each.id === "observe")!;
  unregister("observe");
  const off = await options();
  putBack(pkg);

  expect(on).toEqual(["Summary", "Observational memory"]);
  expect(off).toEqual(["Summary"]);
});

test("Settings → Observational memory shows desk's defaults and saves only what the owner set", async () => {
  const sent: unknown[] = [];
  answerWith((request) => {
    if (request.url === "/api/models") return Response.json([{ id: "claude-haiku-5-5", name: "Haiku", contextWindow: 200_000, efforts: [] }]);
    if (request.url !== "/api/settings") return undefined;
    if (request.body) sent.push(request.body);
    return Response.json({ file: { observational: { promote: "ask" } } });
  });
  await refreshModels();
  const { page, done } = await mount(storeWith([]), <ObservationalSection />);
  await settle();
  const values = all(page, tagged("input")).map((input: any) => propsOf(input, () => true).value);
  const condenseAt = all(page, tagged("input"))[1];
  await act(async () => propsOf(condenseAt, () => true).onChange({ target: { value: "80000" } }));
  await act(async () => propsOf(all(page, tagged("select"))[0], () => true).onChange({ target: { value: "anthropic claude-haiku-5-5" } }));
  await click(page, "Save");
  await done();

  expect(values).toEqual([6000, 60_000, 20, 40_000]);
  expect(sent).toEqual([{ settings: { observational: { promote: "ask", condenseAt: 80_000, model: { provider: "anthropic", model: "claude-haiku-5-5" } } } }]);
});

test("desk_help has the note, and a new chat leaves it out while the package is off", () => {
  const note = builtinNotes.find((each) => each.topic === "observational memory")!;
  expect(note.package).toBe("observe");
  expect(activeNotes({ disabledPackages: ["observe"] }, builtinNotes, false)).not.toContain(note);
  expect(activeNotes({}, builtinNotes, false)).toContain(note);
});
