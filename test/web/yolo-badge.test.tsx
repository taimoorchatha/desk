// The pane badge and the sidebar mark (docs/spec/yolo.md, YD2).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { YoloBadge } from "../../src/web/packages/yolo/badge.tsx";
import { YoloMark } from "../../src/web/packages/yolo/mark.tsx";
import { desk, event, fakeDesk, mount, on, restoreFetch, thread } from "./yolo-mount.tsx";

beforeEach(fakeDesk);
afterEach(restoreFetch);

const assistant = (input: number) => ["msg.assistant", { content: [], usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } }] as [string, unknown];

test("plain YOLO is amber and shows what is spent of the cap; it is red with YOLO + network", async () => {
  const plain = thread(on("yolo"), assistant(340_000));
  let ui = await mount(plain.store, <YoloBadge thread="t1" />);
  expect(ui.text()).toContain("YOLO · 340k of 2.0M tokens · until closed");
  expect(ui.classOf("YOLO")).toBe("banner yolo-badge");
  await ui.unmount();

  const network = thread(on("yolo_network", { pinned: true }));
  ui = await mount(network.store, <YoloBadge thread="t1" />);
  expect(ui.text()).toContain("YOLO + network · 0 of 2.0M tokens · pinned");
  expect(ui.classOf("YOLO")).toBe("banner danger yolo-badge");
  await ui.unmount();
});

test("plain YOLO is red when the chat holds an Always network rule, and says why", async () => {
  const rule = { tool: "run_command", match: "network", effect: "allow" };
  const chat = thread(["perm.rule", { rule }], on("yolo"));
  const ui = await mount(chat.store, <YoloBadge thread="t1" />);
  expect(ui.text()).toContain("YOLO + network (always for this chat)");
  expect(ui.classOf("YOLO")).toBe("banner danger yolo-badge");
  await ui.unmount();
});

test("Off posts default; Pin and Unpin post the shown mode as from", async () => {
  const chat = thread(on("yolo"));
  let ui = await mount(chat.store, <YoloBadge thread="t1" />);
  await ui.click("Off");
  await ui.click("Pin");
  expect(desk.posted.map((post) => post.body)).toEqual([{ mode: "default" }, { mode: "yolo", pinned: true, from: "yolo" }]);
  await ui.unmount();

  const pinned = thread(on("yolo_network", { pinned: true }));
  ui = await mount(pinned.store, <YoloBadge thread="t1" />);
  await ui.click("Unpin");
  expect(desk.posted[2]!.body).toEqual({ mode: "yolo_network", pinned: false, from: "yolo_network" });
  await ui.unmount();
});

test("the badge says when the risk check is off, and is grey and paused when desk can't allow YOLO now", async () => {
  const chat = thread(on("yolo"));
  desk.yolo = { available: true, riskCheck: false };
  let ui = await mount(chat.store, <YoloBadge thread="t1" />);
  expect(ui.text()).toContain("until closed · no risk check");
  await ui.unmount();

  desk.yolo = { available: false, reason: "YOLO needs the sandbox" };
  ui = await mount(chat.store, <YoloBadge thread="t1" />);
  expect(ui.text()).toContain("YOLO paused: YOLO needs the sandbox.");
  expect(ui.text()).not.toContain("tokens");
  await ui.unmount();
});

test("a chat that is not in YOLO shows no badge and asks desk nothing", async () => {
  const urls: string[] = [];
  const asked = globalThis.fetch;
  globalThis.fetch = ((url: string) => (urls.push(url), asked(url))) as typeof fetch;
  const chat = thread(on("yolo"), ["perm.mode_changed", { mode: "default", by: "closed" }]);
  const ui = await mount(chat.store, <YoloBadge thread="t1" />);
  expect(ui.text()).toBe("");
  expect(urls).toEqual([]);
  await ui.unmount();
});

test("the mark appears with YOLO and goes when it turns off", async () => {
  const chat = thread(on("yolo_network"));
  const ui = await mount(chat.store, <YoloMark thread="t1" />);
  expect(ui.text()).toBe("YOLO+net");
  await ui.unmount();

  const plain = thread(on("yolo"));
  let marked = await mount(plain.store, <YoloMark thread="t1" />);
  expect(marked.text()).toBe("YOLO");
  plain.store.apply({ type: "event", event: event("perm.mode_changed", { mode: "default", by: "owner" }) });
  await marked.unmount();
  marked = await mount(plain.store, <YoloMark thread="t1" />);
  expect(marked.text()).toBe("");
  await marked.unmount();
});
