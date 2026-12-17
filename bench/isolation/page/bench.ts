// Runs in the page bench's page only (serve.ts), beside desk's own code. It
// lays the chats out side by side, light first, sends the heavy messages,
// waits until each heavy chat has the plan's steps of history, then records,
// for the plan's seconds: frame intervals, long tasks, and how long a
// keystroke in the light pane takes to reach the screen.
// As desk's own page does, so the page's session token goes with each request.
import { deskFetch } from "../../../src/web/api.ts";
import type { Layout, Pane } from "../../../src/web/packages/panes/layout.ts";
import { percentile, summarize } from "../probe.ts";

type Plan = { light: string; heavy: string[]; message: string; warmSteps: number; secs: number };

// Equal widths: each split gives its first pane 1/(panes left).
export function sideBySide(threads: string[]): Layout {
  const leaf = (thread: string): Pane => ({ type: "leaf", id: `leaf-${thread}`, tabs: [{ kind: "chat", thread }], active: 0 });
  let root = leaf(threads.at(-1)!);
  for (let i = threads.length - 2; i >= 0; i--) {
    root = { type: "split", id: `split-${i}`, direction: "row", ratio: 1 / (threads.length - i), first: leaf(threads[i]!), second: root };
  }
  return { root, main: `leaf-${threads[0]}`, focused: `leaf-${threads[0]}` };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// isolation.md budgets input latency at p50 and p95.
export function inputLatency(keys: number[]) {
  const sorted = [...keys].sort((a, b) => a - b);
  return { ...summarize(keys), p95: percentile(sorted, 95) };
}

async function sendAndWarm(plan: Plan) {
  const post = { method: "POST", headers: { "content-type": "application/json" } };
  for (const thread of plan.heavy) {
    void deskFetch(`/api/threads/${thread}/messages`, { ...post, body: JSON.stringify({ text: plan.message, clientId: crypto.randomUUID() }) });
  }
  let steps = 0;
  while (steps < plan.warmSteps) {
    await sleep(500);
    steps = (await (await deskFetch("/bench/page/steps")).json()).steps;
  }
}

async function measure(plan: Plan) {
  const frames: number[] = [];
  const longTasks: number[] = [];
  const keys: number[] = [];
  let measuring = true;
  new PerformanceObserver((list) => longTasks.push(...list.getEntries().map((entry) => entry.duration))).observe({ type: "longtask" });
  let lastFrame = performance.now();
  const onFrame = (now: number) => {
    frames.push(now - lastFrame);
    lastFrame = now;
    if (measuring) requestAnimationFrame(onFrame);
  };
  requestAnimationFrame(onFrame);

  // A keystroke is due every 100 to 200 ms. Its latency runs from when it was
  // due, so it includes any wait behind other work, to the frame after it rendered.
  const textarea = document.querySelector<HTMLTextAreaElement>(`[data-pane="leaf-${plan.light}"] textarea`)!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  let due = performance.now();
  function type() {
    const dueAt = due;
    // The native setter and an input event, so React's onChange runs as for a real key.
    setValue.call(textarea, textarea.value.length > 40 ? "" : `${textarea.value}x`);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    requestAnimationFrame(() => setTimeout(() => keys.push(performance.now() - dueAt)));
    due += 100 + Math.random() * 100;
    if (measuring) setTimeout(type, Math.max(0, due - performance.now()));
  }
  type();

  await sleep(plan.secs * 1000);
  measuring = false;
  const longTaskMs = longTasks.reduce((sum, ms) => sum + ms, 0);
  return {
    fps: frames.length / plan.secs,
    frame: summarize(frames),
    // Unverified: headless Chrome reported none, even at 26 fps with 133 ms
    // frames. Trust these only once real Chrome has shown a nonzero count.
    longTasks: { verified: false, count: longTasks.length, share: longTaskMs / (plan.secs * 1000) },
    input: inputLatency(keys),
    visible: document.visibilityState,
  };
}

// The first load lays the panes out and reloads; the second measures.
async function main() {
  // The page keeps a sign-in link's token only once desk has accepted it
  // (src/web/session.ts), which can be after this first asks.
  let answer = await deskFetch("/bench/page/plan");
  while (!answer.ok) {
    await sleep(100);
    answer = await deskFetch("/bench/page/plan");
  }
  const plan: Plan = await answer.json();
  if (sessionStorage.getItem("bench.laidOut") !== "1") {
    sessionStorage.setItem("bench.laidOut", "1");
    localStorage.setItem("desk.panes", JSON.stringify(sideBySide([plan.light, ...plan.heavy])));
    location.reload();
    return;
  }
  await sleep(2000); // the replay settles
  await sendAndWarm(plan);
  const numbers = await measure(plan);
  await deskFetch("/bench/page/results", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(numbers) });
  document.title = "bench done";
}

// Only on serve.ts's page: tests import sideBySide where another file may have faked a document.
if (globalThis.document?.body?.dataset?.bench === "page") void main();
