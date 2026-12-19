// Activity's sections. Every value is drawn as text, never as HTML: a chat's
// title and a command's words come from the model.
import { useContext, useState } from "react";
import type { Activity, MachineFacts } from "../../../pool/activity.ts";
import type { PoolState } from "../../../types.ts";
import { StoreContext, threadLabel, type Store } from "../../store.ts";
import { chatsWord, descendantsOf } from "../children/tree.ts";
import { bytesText, dollarsText, durationText, tokensText } from "./format.ts";
import type { ChatRow, ServiceRow } from "./rows.ts";

const coresText = (cores: number) => `${cores.toFixed(1)} ${cores === 1 ? "core" : "cores"}`;

function machineLines(machine: MachineFacts): [string, string][] {
  const { cpu } = machine;
  const kinds = machine.performanceCores === undefined ? "" : ` (${machine.performanceCores} performance, ${machine.efficiencyCores ?? 0} efficiency)`;
  const lines: [string, string][] = [
    ["Cores", `${machine.logicalCores}${kinds}`],
    ["CPU busy", `${coresText(cpu.machine)}: desk ${coresText(cpu.desk)}, its commands ${coresText(cpu.commands)}, everything else ${coresText(cpu.others)}`],
    ["Memory", `${bytesText(machine.memoryUsedBytes)} of ${bytesText(machine.memoryTotalBytes)} used, swap ${bytesText(machine.swapUsedBytes)}`],
    ...machine.freeDisk.map((disk): [string, string] => ["Free disk", `${bytesText(disk.freeBytes)} at ${disk.path}`]),
    ["Power", machine.onBattery ? "on battery" : "plugged in"],
  ];
  if (machine.heat) lines.push(["Heat", machine.heat]);
  return lines;
}

export function NowSection({ pool, machine }: { pool: PoolState | null; machine: MachineFacts | null }) {
  const words = pool ? (pool.reason ? `${pool.strain} · ${pool.reason}` : pool.strain) : "waiting for the machine's first reading";
  return (
    <section className="activity-section">
      <h2>Now</h2>
      <p className="activity-strain" data-strain={pool?.strain}>{words}</p>
      {machine && (
        <dl className="activity-facts">
          {machineLines(machine).map(([name, value], i) => (
            <div key={i}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

const KIND_WORDS = { chat: "", subtask: "subtask · ", btw: "side question · " };

function costNote(activity: Activity | null): string {
  const checked = Object.entries(activity?.pricesChecked ?? {});
  if (checked.length === 0) return "Cost is estimated from list prices, and shown only for models with a known price; the rest show tokens only.";
  return `Cost is estimated from list prices (${checked.map(([provider, date]) => `${provider} checked ${date}`).join(", ")}); a model with no known price shows tokens only.`;
}

// A chat's row adds in everything under it (docs/spec/child-chats.md, decision
// 11), with one folded sub-row per chat it started, that chat's own family
// added in. A running chat under a listed one shows only in its sub-row, so
// the sub-row says what its family is doing, and the fold says how many wait
// for the owner: a folded row must never hide that.
// A triage sub-row joins these once the usage tells triage calls apart.
type Spend = { promptToday: number; outputToday: number; costToday: number | null; costMonth: number | null; cores: number; memoryBytes: number };
type SubRow = Spend & { thread: string; label: string; model: string; state: string };
type Family = { row: ChatRow; total: Spend; kids: SubRow[]; waiting: number };

const WAITING = "waiting for you";
// A family's state is its most pressing member's: the owner's attention first.
const PRESSING = [WAITING, "running a command", "running a tool", "thinking"];

function familyState(ids: string[], stateOf: Map<string, string>): string {
  const states = ids.map((id) => stateOf.get(id));
  return PRESSING.find((state) => states.includes(state)) ?? "idle";
}

// A model with no price adds nothing to the cost; a sum with none priced has none to show.
const addCost = (total: number | null, more: number | null) => (total === null && more === null ? null : (total ?? 0) + (more ?? 0));

function spendOf(ids: string[], activity: Activity | null): Spend {
  const spend: Spend = { promptToday: 0, outputToday: 0, costToday: null, costMonth: null, cores: 0, memoryBytes: 0 };
  for (const usage of activity?.usage ?? []) {
    if (!ids.includes(usage.thread)) continue;
    spend.promptToday += usage.today.promptTokens;
    spend.outputToday += usage.today.outputTokens;
    spend.costToday = addCost(spend.costToday, usage.today.costUsd);
    spend.costMonth = addCost(spend.costMonth, usage.month.costUsd);
  }
  for (const id of ids) {
    spend.cores += activity?.commands[id]?.cores ?? 0;
    spend.memoryBytes += activity?.commands[id]?.memoryBytes ?? 0;
  }
  return spend;
}

function familiesOf(rows: ChatRow[], store: Store | null, activity: Activity | null): Family[] {
  if (!store) return rows.map((row) => ({ row, total: row, kids: [], waiting: 0 }));
  const state = store.get();
  const stateOf = new Map(rows.map((row) => [row.thread, row.state]));
  const threads = [...state.threads.values()];
  const below = new Map(rows.map((row) => [row.thread, descendantsOf(threads, row.thread)]));
  const covered = new Set([...below.values()].flat().map((each) => each.id));
  return rows
    .filter((row) => !covered.has(row.thread))
    .map((row) => {
      const kids = threads.filter((each) => each.parent === row.thread).map((kid): SubRow => {
        const family = [kid, ...threads.filter((each) => each.chat === kid.id && each.id !== kid.id), ...descendantsOf(threads, kid.id)].map((each) => each.id);
        const label = threadLabel(state, kid.id) ?? kid.title;
        return { thread: kid.id, label, model: kid.model, state: familyState(family, stateOf), ...spendOf(family, activity) };
      });
      const ids = [row.thread, ...below.get(row.thread)!.map((each) => each.id)];
      const waiting = kids.filter((kid) => kid.state === WAITING).length;
      return { row, total: spendOf(ids, activity), kids, waiting };
    });
}

function ChatFamily({ family }: { family: Family }) {
  const [isOpen, setOpen] = useState(false);
  const { row, total, kids, waiting } = family;
  return (
    <>
      <tr>
        <td>
          <a href={`#t-${row.thread}`}>{KIND_WORDS[row.kind]}{row.label}</a>
          {kids.length > 0 && (
            <button className="activity-fold" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
              {isOpen ? "▾" : "▸"} {chatsWord(kids.length)}{waiting > 0 ? ` · ${waiting} ${WAITING}` : ""}
            </button>
          )}
        </td>
        <td data-label="State">{row.state}{row.forChat ? ` (for ${row.forChat})` : ""}</td>
        <SpendCells spend={total} />
        <td data-label="Model">{row.model} ({row.provider})</td>
      </tr>
      {isOpen && kids.map((kid) => (
        <tr key={kid.thread} className="activity-sub">
          <td>↳ <a href={`#t-${kid.thread}`}>{kid.label}</a></td>
          <td data-label="State">{kid.state}</td>
          <SpendCells spend={kid} />
          <td data-label="Model">{kid.model}</td>
        </tr>
      ))}
    </>
  );
}

function SpendCells({ spend }: { spend: Spend }) {
  return (
    <>
      <td data-label="Cores">{coresText(spend.cores)}</td>
      <td data-label="Memory">{bytesText(spend.memoryBytes)}</td>
      <td data-label="Tokens today">{tokensText(spend.promptToday)} in · {tokensText(spend.outputToday)} out</td>
      <td data-label="Cost today">{dollarsText(spend.costToday)}</td>
      <td data-label="Cost this month">{dollarsText(spend.costMonth)}</td>
    </>
  );
}

export function ChatsSection({ rows, activity }: { rows: ChatRow[]; activity: Activity | null }) {
  // Read without useStore: a section drawn outside the App has no families to add.
  const store = useContext(StoreContext);
  return (
    <section className="activity-section">
      <h2>Chats</h2>
      {rows.length === 0 ? (
        <p className="activity-empty">No chat is running or waiting for you.</p>
      ) : (
        <div className="activity-scroll">
          <table className="activity-table">
            <thead>
              <tr>
                <th>Chat</th><th>State</th><th>Cores</th><th>Memory</th><th>Tokens today</th><th>Cost today</th><th>Cost this month</th><th>Model</th>
              </tr>
            </thead>
            <tbody>
              {familiesOf(rows, store, activity).map((family) => <ChatFamily key={family.row.thread} family={family} />)}
            </tbody>
          </table>
        </div>
      )}
      <p className="activity-note">{costNote(activity)}</p>
    </section>
  );
}

export function ServicesSection({ rows }: { rows: ServiceRow[] }) {
  return (
    <section className="activity-section">
      <h2>Services</h2>
      <p className="activity-note">Commands that have run for over a minute, such as dev servers and watchers. The cores and memory are the whole chat's commands.</p>
      {rows.length === 0 ? (
        <p className="activity-empty">None running.</p>
      ) : (
        <ul className="activity-list">
          {rows.map((row, i) => (
            <li key={i}>
              <code>{row.command}</code> in <a href={`#t-${row.thread}`}>{row.label}</a>, running {durationText(row.runningMs)}, {coresText(row.cores)}, {bytesText(row.memoryBytes)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function RateLimitsSection({ activity }: { activity: Activity | null }) {
  const limits = activity?.rateLimits ?? [];
  return (
    <section className="activity-section">
      <h2>Rate limits</h2>
      {limits.length === 0 ? (
        <p className="activity-empty">No 429 or 529 retries in the last hour.</p>
      ) : (
        <ul className="activity-list">
          {limits.map((limit) => (
            <li key={`${limit.model}-${limit.status}`}>
              {limit.model}: {limit.count} {limit.count === 1 ? "retry" : "retries"} after a {limit.status}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
