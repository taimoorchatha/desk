import { afterEach, beforeEach, expect, test } from "bun:test";
import { startPageMetrics } from "../../src/web/page-metrics.ts";

type Entry = { startTime: number; processingStart?: number; duration: number };
const observers: { type: string; options: { durationThreshold?: number }; callback: (list: { getEntries(): Entry[] }) => void; disconnected: boolean }[] = [];
let supported: string[];
let visibility: string;
const posts: { path: string; body: any }[] = [];

const globals = globalThis as any;
const saved = { PerformanceObserver: globals.PerformanceObserver, document: globals.document, fetch: globals.fetch };

beforeEach(() => {
  observers.length = 0;
  posts.length = 0;
  supported = ["event", "longtask"];
  visibility = "visible";
  globals.PerformanceObserver = class {
    static get supportedEntryTypes() {
      return supported;
    }
    private seen: (typeof observers)[number] | null = null;
    constructor(private callback: (typeof observers)[number]["callback"]) {}
    observe(options: { type: string; durationThreshold?: number }) {
      this.seen = { type: options.type, options, callback: this.callback, disconnected: false };
      observers.push(this.seen);
    }
    disconnect() {
      this.seen!.disconnected = true;
    }
  };
  globals.document = { get visibilityState() { return visibility; } };
  globals.fetch = async (path: string, init: { body: string }) => {
    posts.push({ path, body: JSON.parse(init.body) });
    return Response.json({ ok: true });
  };
});
// A global the run didn't have is deleted, not left behind as undefined.
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete globals[name];
    else globals[name] = value;
  }
});

const tell = (type: string, ...entries: Entry[]) => observers.find((o) => o.type === type)!.callback({ getEntries: () => entries });

test("slow events and long tasks go to the server once an interval, as milliseconds", async () => {
  const stop = startPageMetrics(20);
  expect(observers.find((o) => o.type === "event")!.options.durationThreshold).toBe(16);
  tell("event", { startTime: 100, processingStart: 130, duration: 40 });
  tell("longtask", { startTime: 0, duration: 75 });
  await Bun.sleep(50);
  stop();
  expect(posts).toEqual([{ path: "/api/metrics/page", body: { inputDelay: [30], longTasks: [75] } }]);
});

test("a quiet interval sends nothing, and a hidden page's samples are dropped", async () => {
  const stop = startPageMetrics(20);
  await Bun.sleep(30);
  visibility = "hidden";
  tell("longtask", { startTime: 0, duration: 90 });
  await Bun.sleep(30);
  visibility = "visible";
  await Bun.sleep(30);
  stop();
  expect(posts).toEqual([]);
});

test("a browser without Long Tasks reports none, and stopping disconnects the observers", () => {
  supported = ["event"];
  const stop = startPageMetrics(20);
  expect(observers.map((o) => o.type)).toEqual(["event"]);
  stop();
  expect(observers.every((o) => o.disconnected)).toBe(true);
});

test("no more than 1000 samples are kept for a minute", async () => {
  const stop = startPageMetrics(20);
  tell("longtask", ...Array.from({ length: 1500 }, () => ({ startTime: 0, duration: 50 })));
  await Bun.sleep(40);
  stop();
  expect(posts[0]!.body.longTasks).toHaveLength(1000);
});

test("a tick with nothing to send never reads `document`, which a torn-down page lacks", async () => {
  delete globals.document;
  const stop = startPageMetrics(10);
  await Bun.sleep(40);
  stop();
  expect(posts).toEqual([]);
});
