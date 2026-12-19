// A message's actions sit in one row under it, hidden until wanted, so the
// conversation is what shows (TIGHT). happy-dom doesn't lay out, so the CSS
// rules the Chrome check relied on are checked as text.
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { WithActions } from "../../src/web/hover-actions.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(type: string, data: unknown, parent?: string): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", parent, type, v: 1, at, epoch: 0, data, cursor };
}

function render(events: StoredEvent[]): string {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  (globalThis as any).location = { hash: "#t-t1" };
  return renderToStaticMarkup(<App store={store} />);
}

const usage = { input: 4000, output: 53, cacheRead: 0, cacheWrite: 0 };
const words = (text: string) => [{ type: "text", text, citations: null }];

// A question, a reply that says something and then calls a tool, the call, and a final answer.
function turn(outcome: string | null): StoredEvent[] {
  // Built in log order: the store drops an event older than one it holds.
  const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
  const question = event("msg.user", { text: "Look around", clientId: "c1" });
  const started = event("execution.started", { executionId: "x1" });
  const call = { type: "tool_use", id: "k", name: "read_file", input: {} };
  // Stopped before the answer, the reply drew no row of its own.
  const said = outcome === "stopped" ? [] : words("Looking first");
  const first = event("msg.assistant", { executionId: "x1", model: "m", content: [...said, call], stopReason: "tool_use", usage }, question.id);
  const events = [
    created,
    question,
    started,
    first,
    event("tool.started", { executionId: "x1", callId: "k", name: "read_file", input: {}, title: "read a.md", kind: "read" }),
    event("tool.ended", { executionId: "x1", callId: "k", status: "completed", output: "text", ms: 1 }),
  ];
  const ended = events.at(-1)!.id;
  if (outcome !== "stopped") events.push(event("msg.assistant", { executionId: "x1", model: "m", content: words("All done"), stopReason: "end_turn", usage }, ended));
  if (outcome) events.push(event("execution.ended", { executionId: "x1", outcome }));
  return events;
}

// The action row drawn under the message that holds `text`.
function rowUnder(html: string, text: string): string {
  const start = html.indexOf('<div class="actions">', html.indexOf(text));
  return html.slice(start, html.indexOf('class="more"', start));
}

test("a reply's Copy, its actions and the whole reply's cost share one row under its last words", () => {
  const html = render(turn("done"));
  const row = rowUnder(html, "All done");
  for (const label of ["Copy", "Redact", "Branch from here", "8.0k in · 0 cached · 106 out"]) expect(row).toContain(label);
  expect(html.match(/ in · /g)).toHaveLength(1);
  expect(rowUnder(html, "Looking first")).not.toContain(" in · ");
});

test("a reply still running shows no cost yet", () => {
  expect(render(turn(null))).not.toContain(" in · ");
});

test("the owner's message keeps Redact and both branch actions in its row", () => {
  const row = rowUnder(render(turn("done")), "Look around");
  for (const label of ["Redact", "Edit in new branch", "Retry in new branch"]) expect(row).toContain(label);
});

test("a stopped reply's notice stays in view, with the cost in its row", () => {
  const html = render(turn("stopped"));
  expect(html).toContain('<div class="msg notice error">Stopped</div>');
  expect(rowUnder(html, "Stopped")).toContain("4.0k in · 0 cached · 53 out");
});

test("⋯ shows the actions where there is no hover, and hides them again", async () => {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<WithActions actions={<button>Redact</button>}>hi</WithActions>));
  const wrapper = dom.container.childNodes[0];
  const more = wrapper.childNodes.find((node: any) => node.textContent === "⋯");
  const click = () => more[Object.keys(more).find((key) => key.startsWith("__reactProps"))!].onClick();
  expect(more.attributes["aria-label"]).toBe("Show actions");
  await act(async () => click());
  expect(wrapper.attributes.class).toBe("msg with-actions open");
  expect(more.attributes["aria-expanded"]).toBe("true");
  await act(async () => click());
  expect(wrapper.attributes.class).toBe("msg with-actions");
  await act(async () => root.unmount());
  dom.uninstall();
});

const css = await Bun.file(join(import.meta.dir, "../../src/web/hover-actions.css")).text();

test("hidden actions stay reachable by Tab and screen readers, and show on hover, focus and ⋯", () => {
  expect(css).not.toMatch(/\.actions[^{]*\{[^}]*display: none/);
  expect(css).not.toContain("visibility");
  expect(css).toContain("{ opacity: 0; }");
  expect(css).toContain(".with-actions:is(:hover, :has(:focus-visible), .open) > .actions > *");
  // Out of the flow, in the gap under the message, so showing them moves nothing.
  expect(css).toMatch(/\.with-actions > \.actions \{ position: absolute; top: 100%;/);
});

test("forms, errors, notices and branch switchers are never hidden", () => {
  expect(css).toContain(".with-actions > .actions > :not(form, .confirm, .error, .notice, .branch-switcher, .tangent-chip, .safety-action)");
  expect(css).toContain(".with-actions > .actions > .safety-action > :not(form, .confirm, .error, .notice)");
  expect(css).toContain(".with-actions > .actions:has(form, .confirm, .error, .notice, .branch-switcher, .tangent-chip) { position: static;");
});

// The floating row has a 22 px gap; a second line painted over the next message on a narrow window.
test("a floating row keeps to one line, and only a row with its own room wraps", () => {
  const floating = css.match(/\.with-actions > \.actions \{ position: absolute;[^}]*\}/)![0];
  expect(floating).toContain("flex-wrap: nowrap;");
  expect(floating).toContain("white-space: nowrap;");
  expect(css).toMatch(/\.with-actions > \.actions \.usage \{[^}]*min-width: 0; overflow: hidden; text-overflow: ellipsis;/);
  expect(css).toMatch(/:has\(form, \.confirm, \.error, \.notice, \.branch-switcher, \.tangent-chip\) \{ position: static;[^}]*flex-wrap: wrap; white-space: normal;/);
});
