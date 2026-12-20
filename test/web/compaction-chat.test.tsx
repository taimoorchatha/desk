// A chat's own automatic-compaction choice (docs/spec/compaction.md, decision
// 17): the header says when it is off, and the meter's menu flips it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createStore } from "../../src/web/store.ts";
import { ownAuto, AutoCompactionHeader } from "../../src/web/packages/compaction/chat.tsx";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { ContextMeter } from "../../src/web/packages/compaction/meter.tsx";
import { answerWith, button, click, created, event, fakeFetch, mount, propsOf, realFetchBack, requests, storeWith, threeExchanges } from "./compaction-kit.tsx";

beforeEach(fakeFetch);
afterEach(realFetchBack);

// What /api/settings gives: the file's compaction block is the default for every chat.
const settingsSay = (compaction: object) => answerWith((request) => (request.url === "/api/settings" ? Response.json({ effective: {}, file: { compaction } }) : undefined));
const header = (store: ReturnType<typeof storeWith>) => mount(store, <AutoCompactionHeader thread="t1" />);
const openMenu = (page: any) => act(async () => propsOf(page, (node) => node.tagName === "button" && node.attributes?.class === "context-meter").onClick());
const switchLabel = (page: any) => page.textContent.match(/Automatic compaction for this chat: (on|off)/)?.[1];

test("the package puts the header in every chat", () => {
  const pkg = builtinPackages.find((each) => each.id === "compaction")!;
  expect((pkg.slots!["chat.header"] as any[]).map((each) => each.render)).toContain(AutoCompactionHeader);
});

test("the newest auto in thread order is the chat's own, and a flavour alone says nothing", () => {
  const off = event("compaction.chat_set", { auto: false });
  const on = event("compaction.chat_set", { auto: true });
  const flavour = event("compaction.chat_set", { flavour: "summary" });
  const off2 = event("compaction.chat_set", { auto: false });

  expect(ownAuto([created()])).toBeUndefined();
  expect(ownAuto([created(), off, on, flavour])).toBe(true);
  expect(ownAuto([created(), off, on, off2])).toBe(false);
  expect(ownAuto([created(), off, flavour])).toBe(false);
  // Arrival order isn't thread order: the later-written on wins though it came first.
  expect(ownAuto([on, off])).toBe(true);
});

test("the header says auto-compaction off while the chat has turned it off", async () => {
  const { page, done } = await header(storeWith([...threeExchanges(), event("compaction.chat_set", { auto: false })]));
  expect(page.textContent).toContain("auto-compaction off");
  await done();
});

test("a chat that turned it back on says nothing, even with it off in settings", async () => {
  settingsSay({ auto: false });
  const { page, done } = await header(storeWith([...threeExchanges(), event("compaction.chat_set", { auto: false }), event("compaction.chat_set", { auto: true })]));
  expect(page.textContent).toBe("");
  expect(requests.some((request) => request.url === "/api/settings")).toBe(false);
  await done();
});

test("a chat that never chose follows settings.json: off says so, on and unset say nothing", async () => {
  settingsSay({ auto: false });
  const off = await header(storeWith(threeExchanges()));
  expect(off.page.textContent).toContain("auto-compaction off");
  await off.done();

  settingsSay({});
  const unset = await header(storeWith(threeExchanges()));
  expect(unset.page.textContent).toBe("");
  await unset.done();
});

test("while the chat's events are still loading the header says nothing and reads no settings", async () => {
  settingsSay({ auto: false });
  const store = createStore();
  const { page, done } = await mount(store, <AutoCompactionHeader thread="t1" />);
  expect(page.textContent).toBe("");

  await act(async () => {
    store.apply({ type: "event", event: created() });
    store.apply({ type: "event", event: event("compaction.chat_set", { auto: true }) });
    store.apply({ type: "synced", cursor: 2 });
  });

  expect(page.textContent).toBe("");
  expect(requests.some((request) => request.url === "/api/settings")).toBe(false);
  await done();
});

test("a side question has no header line, off or not", async () => {
  settingsSay({ auto: false });
  const { page, done } = await header(storeWith([created({ kind: "btw" })]));
  expect(page.textContent).toBe("");
  await done();
});

test("the meter's menu shows the switch and posts the opposite choice", async () => {
  const store = storeWith(threeExchanges());
  const { page, done } = await mount(store, <ContextMeter thread="t1" running={false} events={store.viewOf("t1")} />);
  await openMenu(page);
  expect(switchLabel(page)).toBe("on");

  await click(page, "Automatic compaction for this chat: on");

  expect(requests.at(-1)).toMatchObject({ url: "/api/threads/t1/compaction", method: "POST", body: { auto: false } });
  await act(async () => store.apply({ type: "event", event: event("compaction.chat_set", { auto: false }, "s1") }));
  expect(switchLabel(page)).toBe("off");
  await done();
});

test("the switch starts from settings.json's default, and desk's refusal is shown", async () => {
  settingsSay({ auto: false });
  const store = storeWith(threeExchanges());
  const { page, done } = await mount(store, <ContextMeter thread="t1" running={false} events={store.viewOf("t1")} />);
  await openMenu(page);
  expect(switchLabel(page)).toBe("off");

  answerWith((request) => (request.url.endsWith("/compaction") ? new Response("No such thread", { status: 404 }) : undefined));
  await click(page, "Automatic compaction for this chat: off");

  expect(page.textContent).toContain("No such thread");
  await done();
});
