import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createBus, type Bus } from "../../src/bus.ts";
import { createClock } from "../../src/node/clock.ts";
import { YOLO_DEFAULTS, type YoloSetting } from "../../src/permissions/rules.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents, threadMode } from "../../src/store/events.ts";
import type { EventData, ServerFrame } from "../../src/types.ts";
import { createOpenChats } from "../../src/yolo/open.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const clock = createClock();
let db: Database;
let now: number;
let timers: { at: number; run: () => void; done: boolean }[];
let published: ServerFrame[];
let bus: Bus;

// A new bus each test, so an earlier test's tracker hears nothing.
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  now = 0;
  timers = [];
  published = [];
  bus = createBus();
  bus.subscribe((frame) => published.push(frame));
});

function after(ms: number, run: () => void) {
  const timer = { at: now + ms, run, done: false };
  timers.push(timer);
  return () => void (timer.done = true);
}

// Moves the fake clock and runs each timer that came due.
function advance(ms: number) {
  now += ms;
  for (const timer of timers) {
    if (timer.done || timer.at > now) continue;
    timer.done = true;
    timer.run();
  }
}

// As the route does: append, then publish.
function setMode(thread: string, data: EventData["perm.mode_changed"]) {
  const event = appendEvent(db, "node-a", clock, { thread, type: "perm.mode_changed", data });
  bus.publish({ type: "event", event });
}

function tracker(setting?: () => YoloSetting) {
  return createOpenChats({ db, node: "node-a", clock, bus, setting, after });
}

const modeOf = (thread: string) => threadMode(db, thread).mode;

test("closing the last tab showing a YOLO chat turns YOLO off after the grace period", () => {
  const open = tracker();
  const tab = {};
  open.shown(tab, ["t1"]);
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  open.closed(tab);
  advance(10 * MINUTE - 1);
  expect(modeOf("t1")).toBe("yolo");
  advance(1);
  expect(modeOf("t1")).toBe("default");
  const last = threadEvents(db, "t1").at(-1)!;
  expect(last.data).toEqual({ mode: "default", by: "closed", minutes: 10 });
  expect(published.at(-1)).toEqual({ type: "event", event: last });
});

test("showing the chat again before the grace period ends keeps YOLO on", () => {
  const open = tracker();
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  advance(5 * MINUTE);
  open.shown({}, ["t1"]);
  advance(60 * MINUTE);
  expect(modeOf("t1")).toBe("yolo");
});

test("a tab that moves its panes away from the chat starts the timer", () => {
  const open = tracker(() => ({ ...YOLO_DEFAULTS, offAfterClosedMinutes: 1 }));
  const tab = {};
  open.shown(tab, ["t1"]);
  setMode("t1", { mode: "yolo_network", by: "owner", capTokens: 1000 });
  open.shown(tab, ["t2"]);
  advance(MINUTE);
  expect(modeOf("t1")).toBe("default");
});

test("a pinned chat stays in YOLO with no tab open", () => {
  const open = tracker();
  setMode("t1", { mode: "yolo", by: "owner", pinned: true, capTokens: 1000 });
  open.closed({});
  advance(60 * MINUTE);
  expect(modeOf("t1")).toBe("yolo");
});

test("unpinning a chat no tab shows starts its grace period", () => {
  tracker();
  setMode("t1", { mode: "yolo", by: "owner", pinned: true, capTokens: 1000 });
  setMode("t1", { mode: "yolo", by: "owner" });
  advance(10 * MINUTE);
  expect(modeOf("t1")).toBe("default");
});

test("a restart with nobody connected turns unpinned YOLO off after the grace period", () => {
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  setMode("t2", { mode: "yolo", by: "owner", pinned: true, capTokens: 1000 });
  tracker();
  advance(10 * MINUTE);
  expect(modeOf("t1")).toBe("default");
  expect(modeOf("t2")).toBe("yolo");
});

test("two tabs showing one chat must both go before the timer starts", () => {
  const open = tracker();
  const [first, second] = [{}, {}];
  open.shown(first, ["t1"]);
  open.shown(second, ["t1"]);
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  open.closed(first);
  advance(60 * MINUTE);
  expect(modeOf("t1")).toBe("yolo");
  open.closed(second);
  advance(10 * MINUTE);
  expect(modeOf("t1")).toBe("default");
});

test("turning YOLO off before the timer ends appends nothing more", () => {
  tracker();
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  setMode("t1", { mode: "default", by: "owner" });
  advance(60 * MINUTE);
  expect(threadEvents(db, "t1")).toHaveLength(2);
});

test("a broken permissions.json still turns YOLO off, after desk's default grace period", () => {
  const open = tracker(() => {
    throw new Error("permissions.json: bad yolo section");
  });
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  open.closed({});
  advance(10 * MINUTE);
  expect(modeOf("t1")).toBe("default");
});

// setTimeout fires at once for any delay over 2^31-1 ms (about 24.8 days), so
// a 30-day grace period is waited out a day at a time.
test("a grace period longer than a timer can hold still waits its whole length", () => {
  const waits: number[] = [];
  const open = createOpenChats({
    db, node: "node-a", clock, bus,
    setting: () => ({ ...YOLO_DEFAULTS, offAfterClosedMinutes: 43_200 }),
    after: (ms, run) => (waits.push(ms), after(ms, run)),
  });
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  open.closed({});
  for (let day = 1; day <= 29; day++) advance(DAY);
  expect(modeOf("t1")).toBe("yolo");
  advance(DAY);
  expect(modeOf("t1")).toBe("default");
  expect(Math.max(...waits)).toBeLessThanOrEqual(2 ** 31 - 1);
});

test("the event keeps the grace period the chat waited, though the setting changes meanwhile", () => {
  let minutes = 1;
  const open = tracker(() => ({ ...YOLO_DEFAULTS, offAfterClosedMinutes: minutes }));
  setMode("t1", { mode: "yolo", by: "owner", capTokens: 1000 });
  open.closed({});
  minutes = 30;
  advance(MINUTE);
  expect(threadEvents(db, "t1").at(-1)!.data).toEqual({ mode: "default", by: "closed", minutes: 1 });
});
