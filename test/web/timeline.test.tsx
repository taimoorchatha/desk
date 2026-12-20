import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { formatUsage } from "../../src/web/packages/chat.tsx";
import { displayOrder, timelineIndex } from "../../src/web/packages/chat-view/chat.tsx";
import { Slot, type TimelineIndex } from "../../src/web/slots.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(type: string, data: unknown, parent?: string): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", parent, type, v: 1, at, epoch: 0, data, cursor };
}

function render(events: StoredEvent[]): string {
  const store = createStore();
  for (const e of events) store.apply({ type: "event", event: e });
  (globalThis as any).location = { hash: "#t-t1" };
  return renderToStaticMarkup(<App store={store} />);
}

const usage = { input: 100, output: 20, cacheRead: 1000, cacheWrite: 0 };

// One model step: a reply calling the named tools, then each call's start and end.
function step(parent: string, calls: { id: string; title: string; status?: EventData["tool.ended"]["status"] }[]): StoredEvent[] {
  const content = calls.map((call) => ({ type: "tool_use", id: call.id, name: "read_file", input: {} }));
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content, stopReason: "tool_use", usage }, parent);
  const started = calls.map((call) => event("tool.started", { executionId: "x1", callId: call.id, name: "read_file", input: {}, title: call.title, kind: "read" }));
  const ended = calls.map((call) => event("tool.ended", { executionId: "x1", callId: call.id, status: call.status ?? "completed", output: "text", ms: 1 }));
  return [reply, ...started, ...ended];
}

// Two steps (two reads, then a third) and a final answer.
function threeSteps(thirdStatus?: EventData["tool.ended"]["status"], ended = true): StoredEvent[] {
  // Built in log order: the store drops an event older than one it holds.
  const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
  const question = event("msg.user", { text: "Read things", clientId: "c1" });
  const started = event("execution.started", { executionId: "x1" });
  const first = step(question.id, [{ id: "a", title: "read a.md" }, { id: "b", title: "read b.md" }]);
  const second = step(first.at(-1)!.id, [{ id: "c", title: "read c.md", status: thirdStatus }]);
  const answer = { executionId: "x1", model: "m", content: [{ type: "text", text: "All done", citations: null }], stopReason: "end_turn", usage };
  const events = [created, question, started, ...first, ...second, event("msg.assistant", answer, second.at(-1)!.id)];
  if (ended) events.push(event("execution.ended", { executionId: "x1", outcome: "done" }));
  return events;
}

test("consecutive steps fold into one line that reads Ran 3 steps", () => {
  const html = render(threeSteps());
  expect(html).toContain("Ran 3 steps");
  expect(html.match(/Ran \d+ step/g)).toHaveLength(1);
  expect(html).not.toContain("read a.md");
  expect(html).toContain("All done");
});

test("an aborted step stays visible while folded", () => {
  const html = render(threeSteps("aborted"));
  expect(html).toContain("Ran 3 steps");
  expect(html).toContain("read c.md");
  expect(html).toContain("aborted");
  expect(html).not.toContain("read a.md");
});

test("the line says Working while the reply runs", () => {
  expect(render(threeSteps("completed", false))).toContain("Working… (3 steps)");
});

// UAT run TE (G226): a branch forked at a finished reply holds its steps but not
// the execution's start or end, and its inherited step read "Working…" for good.
test("a step inherited without its execution's start or end reads Ran, not Working", () => {
  const events = threeSteps("completed", false).filter((e) => e.type !== "execution.started");
  const html = render(events);
  expect(html).toContain("Ran 3 steps");
  expect(html).not.toContain("Working…");
});

test("the usage line format", () => {
  expect(formatUsage({ input: 2000, cacheRead: 8100, cacheWrite: 2200, output: 950 })).toBe("12.3k in · 8.1k cached · 950 out");
  expect(formatUsage({ input: 12, cacheRead: 0, cacheWrite: 0, output: 3 })).toBe("12 in · 0 cached · 3 out");
});

test("a finished reply shows its usage summed over every step", () => {
  expect(render(threeSteps())).toContain("3.3k in · 3.0k cached · 60 out");
});

test("a stopped reply says so, and any ending with an error shows it", () => {
  const stopped = render([...threeSteps("aborted", false), event("execution.ended", { executionId: "x1", outcome: "stopped" })]);
  expect(stopped).toContain("Stopped");
  const limited = render([...threeSteps("completed", false), event("execution.ended", { executionId: "x1", outcome: "done", error: "step limit reached" })]);
  expect(limited).toContain("The reply ended early: step limit reached");
});

// One finished command step whose result says how it ran.
function command(how: { sandboxed?: boolean; network?: boolean }): StoredEvent[] {
  const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
  const question = event("msg.user", { text: "Run it", clientId: "c1" });
  const started = event("execution.started", { executionId: "x1" });
  const call = { type: "tool_use", id: "k", name: "run_command", input: { command: "ls" } };
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage }, question.id);
  const step = event("tool.started", { executionId: "x1", callId: "k", name: "run_command", input: call.input, title: "run ls", kind: "execute" });
  const display = { type: "command", command: "ls", exitCode: 1, stdout: "", stderr: "no", ...how };
  // A failed step stays in view while folded, so its badge shows in a static render.
  const ended = event("tool.ended", { executionId: "x1", callId: "k", status: "error", output: "Exit code 1.", ms: 1, display });
  return [created, question, started, reply, step, ended, event("execution.ended", { executionId: "x1", outcome: "done" })];
}

test("each command says whether it ran sandboxed and with network", () => {
  expect(render(command({ sandboxed: true, network: false }))).toContain('<span class="badge">sandboxed · network off</span>');
  expect(render(command({ sandboxed: false, network: true }))).toContain('<span class="badge danger">unsandboxed · network on</span>');
  expect(render(command({}))).not.toContain('class="badge');
});

// One failed step with this result, so it shows while folded in a static render.
function failedStep(name: string, output: string, display: unknown): StoredEvent[] {
  const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
  const question = event("msg.user", { text: "Do it", clientId: "c1" });
  const started = event("execution.started", { executionId: "x1" });
  const call = { type: "tool_use", id: "k", name, input: {} };
  const reply = event("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage }, question.id);
  const step = event("tool.started", { executionId: "x1", callId: "k", name, input: {}, title: name, kind: "other" });
  const ended = event("tool.ended", { executionId: "x1", callId: "k", status: "error", output, ms: 1, display });
  return [created, question, started, reply, step, ended, event("execution.ended", { executionId: "x1", outcome: "done" })];
}

test("a diff stored trimmed shows the line it starts at in the file", () => {
  const display = { type: "diff", path: "big.ts", before: "a\nb\nc\nold\nd", after: "a\nb\nc\nnew\nd", line: 997 };
  const html = render(failedStep("edit_file", "Edited", display));
  expect(html).toContain("big.ts, line 1000");
  expect(html).toContain('<div class="del">-old</div><div class="add">+new</div>');
});

test("older events render as before: a whole-file diff, and a command with its stdout", () => {
  const diff = { type: "diff", path: "a.ts", before: "a\nold\nb", after: "a\nnew\nb" };
  expect(render(failedStep("edit_file", "Edited", diff))).toContain("a.ts, line 2");
  const old = { type: "command", command: "ls", exitCode: 1, stdout: "a.md", stderr: "no b" };
  const html = render(failedStep("run_command", "Exit code 1.\n\nstdout:\na.md", old));
  expect(html).toContain('<pre>a.md</pre><pre class="stderr">no b</pre><div class="step-status">exit code 1</div>');
});

test("a command stored without stdout shows its output once", () => {
  const display = { type: "command", command: "ls", exitCode: 1 };
  const html = render(failedStep("run_command", "Exit code 1.\n\nstdout:\na.md", display));
  expect(html).toContain('<pre class="command">$ ls</pre><pre>Exit code 1.\n\nstdout:\na.md</pre>');
  expect(html.split("a.md").length).toBe(2);
});

// Each row of a thread, rendered alone, with or without the lookups Chat builds.
function rows(events: StoredEvent[], index?: TimelineIndex): string[] {
  const store = createStore();
  const shown = displayOrder(events);
  return shown.map((each) =>
    renderToStaticMarkup(
      <StoreContext.Provider value={store}>
        <Slot name="message.renderer" keyedBy={each.type} props={{ event: each, events: shown, store, index }} />
      </StoreContext.Provider>,
    ),
  );
}

test("the timeline renders the same with the lookup index as by scanning", () => {
  const queued = event("msg.user", { text: "Later", clientId: "c2", delivery: "queue" });
  const threads = [threeSteps(), threeSteps("aborted"), threeSteps("completed", false), [...threeSteps("completed", false), queued], command({})];
  for (const events of threads) {
    const shown = displayOrder(events);
    expect(rows(events, timelineIndex(shown))).toEqual(rows(events));
  }
});

test("renderers read the index when given one, instead of scanning", () => {
  const events = [...threeSteps("completed", false), event("msg.user", { text: "Later", clientId: "c2", delivery: "queue" })];
  const index = timelineIndex(displayOrder(events));
  // An index that says the reply already ended, though the log doesn't.
  index.endedByExecution.set("x1", events[0]!);
  index.startedOpen = [];
  const html = rows(events, index).join("");
  expect(html).toContain("Ran 3 steps");
  expect(html).not.toContain("Queued until the running reply ends");
  expect(rows(events).join("")).toContain("Queued until the running reply ends");
});

test("a cut after a planned restart's drain shows no red notice; a plain cut still does", () => {
  const start = [event("thread.created", { title: "T", model: "m", effort: "medium", system: "s" }), event("msg.user", { text: "go", clientId: "c1" })];
  const drained = render([...start, event("execution.started", { executionId: "x1" }), event("execution.ended", { executionId: "x1", outcome: "cut", drained: true })]);
  expect(drained).not.toContain("Cut off when desk restarted");
  const crashed = render([...start, event("execution.started", { executionId: "x1" }), event("execution.ended", { executionId: "x1", outcome: "cut" })]);
  expect(crashed).toContain("Cut off when desk restarted");
});

// Audit 2, UI-4: under YOLO or a rule no card was shown, so the step line is
// the owner's record of what ran; a bidi override must not reverse its tail.
test("a step's title, command and diff path show hidden characters as marked escapes", () => {
  const command = "echo hi #\u202E x/~ fr- mr ;";
  const call = { type: "tool_use", id: "c1", name: "run_command", input: { command } };
  const edit = { type: "tool_use", id: "c2", name: "edit_file", input: {} };
  const display = { type: "command", command, sandboxed: true, network: false };
  const diff = { type: "diff", path: "a\u200B.ts", before: "x", after: "y" };
  const html = render([
    event("thread.created", { title: "t", model: "m", effort: "medium", system: "s" }),
    event("msg.user", { text: "go", clientId: "c" }),
    event("execution.started", { executionId: "x1" }),
    event("msg.assistant", { executionId: "x1", model: "m", content: [call, edit], stopReason: "tool_use", usage }),
    event("tool.started", { executionId: "x1", callId: "c1", name: "run_command", input: call.input, title: `run ${command}`, kind: "run" }),
    event("tool.started", { executionId: "x1", callId: "c2", name: "edit_file", input: {}, title: "edit a\u200B.ts", kind: "edit" }),
    event("tool.ended", { executionId: "x1", callId: "c1", status: "error", output: "hi", ms: 1, display }),
    event("tool.ended", { executionId: "x1", callId: "c2", status: "error", output: "no", ms: 1, display: diff }),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
  ]);
  expect(html).not.toContain("\u202E");
  expect(html).not.toContain("\u200B");
  const mark = (code: string) => `<mark class="hidden-char">[U+${code}]</mark>`;
  expect(html).toContain(`run echo hi #${mark("202E")} x/~ fr- mr ;`);
  expect(html).toContain(`$ echo hi #${mark("202E")} x/~ fr- mr ;`);
  expect(html).toContain("This text holds hidden characters, shown above as [U+…]. What runs includes them.");
  expect(html).toContain(`edit a${mark("200B")}.ts`);
  expect(html).toContain(`a${mark("200B")}.ts, line 1`);
});
