// The tool timeline: a reply's consecutive tool steps fold into one line that
// opens to show each step. How a step shows comes from the tool.renderer slot,
// keyed by tool name, with ToolStep as the default. A step's title, command
// and diff path mark hidden characters, as the approval cards do: under YOLO
// or a rule this line is the owner's only record of what ran, and a bidi
// override could make it read as something else. Output stays raw.
import { useContext, useState, type ReactNode } from "react";
import { replyText } from "../../llm/content.ts";
import type { EventData, StoredEvent } from "../../types.ts";
import { HiddenNote, Shown } from "../hidden.tsx";
import { WithActions } from "../hover-actions.tsx";
import { CopyButton } from "../markdown.tsx";
import { definePackage, Slot, type MessageRendererProps, type TimelineIndex, type ToolRendererProps } from "../slots.tsx";
import { TabThreadContext } from "../store.ts";
import "./tools.css";
import { outputText, toolsMenuItems } from "./tools-menu.ts";

// Results and replies that show nothing sit between steps without ending a run.
function continuesRun(event: StoredEvent): boolean {
  if (event.type === "tool.ended") return true;
  if (event.type !== "msg.assistant") return false;
  const data = event.data as EventData["msg.assistant"];
  const hasText = replyText(data.content) !== "";
  return !hasText && data.stopReason !== "refusal";
}

// The steps that fold into one line with the step at `at`; none when an
// earlier step of the same run draws that line.
function runFrom(events: StoredEvent[], at: number): StoredEvent[] {
  for (let i = at - 1; i >= 0; i--) {
    if (events[i]!.type === "tool.started") return [];
    if (!continuesRun(events[i]!)) break;
  }
  const run: StoredEvent[] = [];
  for (let i = at; i < events.length; i++) {
    const event = events[i]!;
    if (event.type === "tool.started") run.push(event);
    else if (!continuesRun(event)) break;
  }
  return run;
}

// A checkpoint is logged right after the calls of the step it was taken
// before, and ends a run, so a line has at most one, just after its last call.
function checkpointAfter(run: StoredEvent[], events: StoredEvent[], index: TimelineIndex | undefined): StoredEvent | undefined {
  const last = run.at(-1)!;
  const next = events[(index?.position.get(last.id) ?? events.indexOf(last)) + 1];
  return next?.type === "checkpoint.created" ? next : undefined;
}

// The mark the context menu finds a step by. The tab's thread, not the
// event's, because a branch shows events it inherited.
function StepMark({ started, children }: { started: StoredEvent; children: ReactNode }) {
  const tab = useContext(TabThreadContext) ?? started.thread;
  return <div className="step-mark" data-menu="tool" data-thread={tab} data-event={started.id}>{children}</div>;
}

function Timeline({ event, events, index }: MessageRendererProps) {
  const [open, setOpen] = useState(false);
  const run = runFrom(events, index?.position.get(event.id) ?? events.indexOf(event));
  if (run.length === 0) return null;
  const checkpoint = checkpointAfter(run, events, index);

  const steps = run.map((startedEvent) => {
    const data = startedEvent.data as EventData["tool.started"];
    const endedEvent = index ? index.endedByCall.get(data.callId) : events.find((e) => isEndOfCall(e, data.callId));
    return { started: data, startedEvent, ended: endedEvent?.data as EventData["tool.ended"] | undefined, endedEvent };
  });
  const executionId = steps[0]!.started.executionId;
  // A branch inherits a step but not its execution's start or end, so only an execution this view saw start can be running.
  const isOpen = (e: StoredEvent) => e.type === "execution.started" && (e.data as EventData["execution.started"]).executionId === executionId;
  const isRunning = index ? index.startedOpen.some(isOpen) : events.some(isOpen) && !events.some((e) => isEndOfExecution(e, executionId));
  const count = steps.length === 1 ? "1 step" : `${steps.length} steps`;
  // Failed and aborted steps stay in view while the line is folded.
  const shown = open ? steps : steps.filter((step) => step.ended && step.ended.status !== "completed");

  const fold = (
    <button className="fold" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "▾" : "▸"} {isRunning ? `Working… (${count})` : `Ran ${count}`}
    </button>
  );
  return (
    <div className="msg timeline">
      {checkpoint ? <WithActions className="step-line" actions={<Slot name="event.action" props={{ event: checkpoint, events }} />}>{fold}</WithActions> : fold}
      {shown.map(({ started, startedEvent, ended, endedEvent }) => {
        const step = <Slot name="tool.renderer" keyedBy={started.name} props={{ started, ended }} fallback={ToolStep} />;
        if (!open || !endedEvent) return <StepMark key={started.callId} started={startedEvent}>{step}</StepMark>;
        const actions = (
          <>
            <Slot name="event.action" props={{ event: startedEvent, events }} />
            <Slot name="event.action" props={{ event: endedEvent, events }} />
          </>
        );
        return (
          <StepMark key={started.callId} started={startedEvent}>
            <WithActions className="step-item" actions={actions}>{step}</WithActions>
          </StepMark>
        );
      })}
    </div>
  );
}

function isEndOfCall(event: StoredEvent, callId: string): boolean {
  return event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === callId;
}

function isEndOfExecution(event: StoredEvent, executionId: string): boolean {
  return event.type === "execution.ended" && (event.data as EventData["execution.ended"]).executionId === executionId;
}

const STATUS_LABEL = { completed: "done", error: "failed", aborted: "aborted" };

// How a command ran, e.g. "sandboxed · network off"; null for other steps
// and for commands logged before desk recorded it.
function sandboxBadge(ended: EventData["tool.ended"] | undefined): string | null {
  const display = ended?.display;
  if (display?.type !== "command" || display.sandboxed === undefined) return null;
  return `${display.sandboxed ? "sandboxed" : "unsandboxed"} · network ${display.network ? "on" : "off"}`;
}

function ToolStep({ started, ended }: ToolRendererProps) {
  const status = ended ? STATUS_LABEL[ended.status] : "running";
  const badge = sandboxBadge(ended);
  return (
    <details className={`step ${status}`}>
      <summary>
        <Shown text={started.title} /> <span className="step-status">{status}</span>
        {badge && <span className={badge.startsWith("sandboxed") ? "badge" : "badge danger"}>{badge}</span>}
      </summary>
      {ended && <StepDetail ended={ended} />}
    </details>
  );
}

function StepDetail({ ended }: { ended: EventData["tool.ended"] }) {
  const display = ended.display;
  if (display?.type === "diff") return <DiffView path={display.path} before={display.before} after={display.after} line={display.line} />;
  if (display?.type !== "command") return <pre>{ended.output}</pre>;
  const isOlderEvent = display.stdout !== undefined || display.stderr !== undefined;
  const command = (
    <>
      <pre className="command">$ <Shown text={display.command} /></pre>
      <HiddenNote texts={[display.command]} />
    </>
  );
  if (!isOlderEvent) {
    return (
      <>
        {command}
        <pre>{ended.output}</pre>
        <CopyButton text={ended.output} />
      </>
    );
  }
  const output = outputText(ended);
  return (
    <>
      {command}
      {display.stdout && <pre>{display.stdout}</pre>}
      {display.stderr && <pre className="stderr">{display.stderr}</pre>}
      <div className="step-status">exit code {display.exitCode ?? "none (killed)"}</div>
      {output && <CopyButton text={output} />}
    </>
  );
}

// tool-timeline.diff: more under a diff, such as the downloads package's
// Download. thread is the tab's; path is the file the diff names, relative to
// the chat's folder.
export type DiffActionProps = { thread: string; path: string };

// Shows the lines between the first and the last line the edit changed.
// `line` is where before and after start; older events hold the whole file.
function DiffView({ path, before, after, line = 1 }: { path: string; before: string; after: string; line?: number }) {
  const thread = useContext(TabThreadContext);
  const old = before.split("\n");
  const now = after.split("\n");
  const shorter = Math.min(old.length, now.length);
  let same = 0;
  while (same < shorter && old[same] === now[same]) same++;
  let sameAtEnd = 0;
  while (sameAtEnd < shorter - same && old.at(-1 - sameAtEnd) === now.at(-1 - sameAtEnd)) sameAtEnd++;
  const removed = old.slice(same, old.length - sameAtEnd);
  const added = now.slice(same, now.length - sameAtEnd);
  return (
    <>
      <pre className="diff">
        <div className="step-status"><Shown text={path} />{`, line ${line + same}`}</div>
        {removed.map((line, i) => <div key={`-${i}`} className="del">-{line}</div>)}
        {added.map((line, i) => <div key={`+${i}`} className="add">+{line}</div>)}
      </pre>
      {thread && <Slot name="tool-timeline.diff" props={{ thread, path }} />}
    </>
  );
}

export const toolTimeline = definePackage({
  id: "tool-timeline",
  defines: { "tool-timeline.diff": { kind: "many" } },
  slots: { "context.menu": toolsMenuItems, "message.renderer": { type: "tool.started", render: Timeline } },
});
