// Activity's Memory section: the last 20 changes to saved memories, read from the page's copy of the memory thread.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { memoryChanges, MemorySection } from "../../src/web/packages/memory/activity.tsx";
import { ActivityPage } from "../../src/web/packages/activity/page.tsx";
import { StoreContext } from "../../src/web/store.ts";
import { activity, created, event, store, T0 } from "./activity-kit.tsx";
import { installDom } from "./dom.ts";

const memory = (type: string, data: object, at = T0) => event("memory", type, data, at);
const saved = (id: string, text: string, by: object = { owner: true }, at = T0) => memory("memory.saved", { id, text, scope: "owner", by, reviewed: true }, at);
const redactionOf = (target: string) => event("memory", "event.redacted", { target, reason: "Deleted for good" });

test("each change shows its verb, the note's start, who and when, newest first", () => {
  const chat = { thread: "t1", call: "c1", model: "m", asked: "card" };
  const frames = [
    created("t1"),
    saved("mem-a", "Tests run with bun test", { owner: true }, T0),
    saved("mem-b", "Never use port 4141", chat, T0 + 1000),
    memory("memory.edited", { id: "mem-a", text: "Tests run with `bun test`" }, T0 + 2000),
    memory("memory.reviewed", { id: "mem-b" }, T0 + 3000),
    memory("memory.forgotten", { id: "mem-b", by: { thread: "t1", call: "c2" } }, T0 + 4000),
    memory("memory.restored", { id: "mem-b" }, T0 + 5000),
  ];
  const s = store(...frames);
  const changes = memoryChanges(s.get().events.get("memory")!);
  expect(changes.map((change) => change.verb)).toEqual(["restored", "forgotten", "kept", "edited", "saved", "saved"]);
  // Kept and forgotten show the note as it read then, and an edit's new text.
  expect(changes[3]).toMatchObject({ text: "Tests run with `bun test`", who: "you" });
  expect(changes[1]).toMatchObject({ text: "Never use port 4141", who: { thread: "t1" } });

  const html = renderToStaticMarkup(<StoreContext.Provider value={s}><MemorySection store={s} /></StoreContext.Provider>);
  expect(html).toContain('<a href="#t-t1">t1</a>');
  expect(html).toContain(new Date(T0 + 5000).toLocaleString());
});

test("only the last 20 changes are listed, a long note is cut at 60 characters and a model's markup stays text", () => {
  const long = "x".repeat(70);
  const frames = Array.from({ length: 25 }, (_, i) => saved(`mem-${i}`, i === 24 ? `<b>${long}</b>` : `note ${i}`, { owner: true }, T0 + i));
  const s = store(...frames);
  const changes = memoryChanges(s.get().events.get("memory")!);
  expect(changes).toHaveLength(20);
  expect(changes[0]!.id).toBe("mem-24");
  expect(changes.at(-1)!.id).toBe("mem-5");
  const html = renderToStaticMarkup(<MemorySection store={s} />);
  expect(html).toContain(`&lt;b&gt;${"x".repeat(57)}…`);
  expect(html).not.toContain("<b>");
});

test("a memory deleted for good leaves the list, and an import and an unlinked chat are named", () => {
  const first = saved("mem-gone", "a secret that slipped past");
  const s = store(first, saved("mem-kept", "kept note", { import: "batch1" }), redactionOf((first as { event: { id: string } }).event.id));
  const changes = memoryChanges(s.get().events.get("memory")!);
  expect(changes.map((change) => change.id)).toEqual(["mem-kept"]);
  expect(changes[0]!.who).toBe("an import");
  expect(renderToStaticMarkup(<MemorySection store={s} />)).toContain("an import");
});

test("a forget by an import's undo is named as the import's", () => {
  const s = store(saved("mem-in", "imported note", { import: "batch1" }), memory("memory.forgotten", { id: "mem-in", by: { import: "batch1" } }, T0 + 1000));
  const changes = memoryChanges(s.get().events.get("memory")!);
  expect(changes[0]).toMatchObject({ verb: "forgotten", who: "an import" });
});

test("with no memory changes the section says so", () => {
  const s = store(created("t1"));
  expect(renderToStaticMarkup(<MemorySection store={s} />)).toContain("No memory has been saved or changed yet.");
});

// That a change reaches an open tab over the socket is test/http/memory.test.ts's; this is only the page redrawing.
test("the Activity page shows the section, and redraws when the page's copy of the memory thread gains an event", async () => {
  const realFetch = globalThis.fetch;
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const s = store(created("t1"));
  try {
    globalThis.fetch = (async () => Response.json(activity)) as unknown as typeof fetch;
    await act(async () => root.render(<StoreContext.Provider value={s}><ActivityPage /></StoreContext.Provider>));
    expect(dom.container.textContent).toContain("No memory has been saved or changed yet.");
    await act(async () => s.apply(saved("mem-live", "Prefers short commits")));
    expect(dom.container.textContent).toContain("saved · Prefers short commits · you");
    await act(async () => root.unmount());
  } finally {
    globalThis.fetch = realFetch;
    dom.uninstall();
  }
});
