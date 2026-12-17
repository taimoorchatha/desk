// The Permissions select and the first-time explanation (docs/spec/yolo.md, YD1).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { YoloPicker } from "../../src/web/packages/yolo/picker.tsx";
import { act, useState } from "react";
import { desk, event, fakeDesk, mount, on, restoreFetch, thread } from "./yolo-mount.tsx";

const globals = globalThis as any;
beforeEach(() => {
  fakeDesk();
  const kept = new Map<string, string>();
  globals.localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) };
});
afterEach(() => {
  restoreFetch();
  delete globals.localStorage;
});

const picker = (running = false) => (chat: ReturnType<typeof thread>) => <YoloPicker thread="t1" running={running} events={chat.events} />;

test("the first choice of each mode explains it; Cancel changes nothing; Turn on posts from the shown mode", async () => {
  const chat = thread();
  const ui = await mount(chat.store, picker()(chat));
  await ui.choose("yolo");
  expect(ui.text()).toContain("desk stops asking before work inside this chat's folder");
  expect(ui.text()).toContain("It ends at 2.0M tokens");
  await ui.click("Cancel");
  expect(desk.posted).toEqual([]);

  await ui.choose("yolo");
  await ui.click("Turn on");
  expect(desk.posted).toEqual([{ url: "/api/threads/t1/yolo", body: { mode: "yolo", from: "default" } }]);

  await ui.choose("yolo");
  expect(ui.text()).not.toContain("desk stops asking");
  expect(desk.posted).toHaveLength(2);
  await ui.choose("yolo_network");
  expect(ui.text()).toContain("Commands can reach the internet without asking");
  await ui.unmount();
});

test("going back to Ask as usual needs no explanation and sends no from", async () => {
  const chat = thread(on("yolo"));
  const ui = await mount(chat.store, picker()(chat));
  await ui.choose("default");
  expect(desk.posted).toEqual([{ url: "/api/threads/t1/yolo", body: { mode: "default" } }]);
  await ui.unmount();
});

test("a disabled option shows the reason: unavailable, folder, or network off", async () => {
  const chat = thread();
  desk.yolo = { available: false, reason: "YOLO needs the sandbox" };
  let ui = await mount(chat.store, picker()(chat));
  expect(ui.options()).toEqual([
    { value: "default", disabled: false, title: undefined },
    { value: "yolo", disabled: true, title: "YOLO needs the sandbox" },
    { value: "yolo_network", disabled: true, title: "YOLO needs the sandbox" },
  ]);
  await ui.unmount();

  desk.yolo = { available: true, network: false };
  desk.folder = { reason: "overlaps desk's checkout" };
  ui = await mount(chat.store, picker()(chat));
  expect(ui.options()[1]).toMatchObject({ disabled: true, title: "overlaps desk's checkout" });
  await ui.unmount();

  desk.folder = {};
  ui = await mount(chat.store, picker()(chat));
  expect(ui.options().map((option: any) => option.disabled)).toEqual([false, false, true]);
  await ui.unmount();
});

test("the picker stays enabled while a reply runs, and a refusal shows the server's words", async () => {
  const chat = thread(["execution.started", { executionId: "x1" }]);
  desk.answer = () => Response.json({ error: "YOLO changed in this chat meanwhile; check it and try again." }, { status: 409 });
  const ui = await mount(chat.store, picker(true)(chat));
  expect(ui.selectDisabled()).toBe(false);
  await ui.choose("yolo");
  await ui.click("Turn on");
  expect(ui.text()).toContain("YOLO changed in this chat meanwhile");
  await ui.unmount();
});

test("a choice made before desk turned YOLO off posts the mode it was made from, so desk refuses it", async () => {
  const chat = thread(on("yolo"));
  let addEvent: (each: ReturnType<typeof event>) => void = () => {};
  function Host() {
    const [events, setEvents] = useState(chat.events);
    addEvent = (each) => setEvents((now) => [...now, each]);
    return <YoloPicker thread="t1" running={true} events={events} />;
  }
  const ui = await mount(chat.store, <Host />);
  await ui.choose("yolo_network");
  // The reply reaches the cap while the owner reads the explanation.
  await act(async () => addEvent(event("perm.mode_changed", { mode: "default", by: "cap" })));
  await ui.click("Turn on");
  expect(desk.posted).toEqual([{ url: "/api/threads/t1/yolo", body: { mode: "yolo_network", from: "yolo" } }]);
  await ui.unmount();
});
