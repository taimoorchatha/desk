import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { deliveryForKey } from "../../src/web/delivery.ts";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

function render(events: StoredEvent[]): string {
  const store = createStore();
  for (const e of events) store.apply({ type: "event", event: e });
  (globalThis as any).location = { hash: "#t-t1" };
  return renderToStaticMarkup(<App store={store} />);
}

function startedThread(): StoredEvent[] {
  return [
    event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" }),
    event("msg.user", { text: "Do a long job", clientId: "c1" }),
    event("execution.started", { executionId: "x1" }),
  ];
}

const plain = { key: "Enter", shiftKey: false, altKey: false, isComposing: false };

test("Enter steers, Alt+Enter queues, and Shift+Enter or an IME confirm doesn't send", () => {
  expect(deliveryForKey(plain)).toBe("steer");
  expect(deliveryForKey({ ...plain, altKey: true })).toBe("queue");
  expect(deliveryForKey({ ...plain, shiftKey: true })).toBeNull();
  expect(deliveryForKey({ ...plain, isComposing: true })).toBeNull();
  expect(deliveryForKey({ ...plain, key: "a" })).toBeNull();
});

test("a running reply shows a Stop button and says what Enter and Alt+Enter do", () => {
  const html = render(startedThread());
  expect(html).toContain(">Stop</button>");
  expect(html).toContain("Enter steers this reply · Alt+Enter queues for after it");
});

test("an idle thread has no Stop button", () => {
  const html = render([...startedThread(), event("execution.ended", { executionId: "x1", outcome: "done" })]);
  expect(html).not.toContain(">Stop</button>");
  expect(html).toContain("Enter sends");
});

test("a queued message says it is waiting until the running reply ends", () => {
  const events = [...startedThread(), event("msg.user", { text: "Then this", clientId: "c2", delivery: "queue" })];
  expect(render(events)).toContain("Queued until the running reply ends");
});

test("a queued message stops saying so once that reply ends", () => {
  const events = [
    ...startedThread(),
    event("msg.user", { text: "Then this", clientId: "c2", delivery: "queue" }),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
    event("execution.started", { executionId: "x2" }),
  ];
  const html = render(events);
  expect(html).toContain("Then this");
  expect(html).not.toContain("Queued until");
});

// Bun's hot reload swaps a module in place, keeping React state such as a
// composer draft, only when every export is a component.
test("app.tsx exports only components, so an edit to it hot-swaps in place", async () => {
  expect(Object.keys(await import("../../src/web/app.tsx"))).toEqual(["App"]);
});
