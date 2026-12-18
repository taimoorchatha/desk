// Activity's sections. Every value is drawn as text, never as HTML: a chat's
// title and a command's words come from the model.
import type { Activity, MachineFacts } from "../../../pool/activity.ts";
import type { PoolState } from "../../../types.ts";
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

export function ChatsSection({ rows, activity }: { rows: ChatRow[]; activity: Activity | null }) {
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
              {rows.map((row) => (
                <tr key={row.thread}>
                  <td><a href={`#t-${row.thread}`}>{KIND_WORDS[row.kind]}{row.label}</a></td>
                  <td data-label="State">{row.state}{row.forChat ? ` (for ${row.forChat})` : ""}</td>
                  <td data-label="Cores">{coresText(row.cores)}</td>
                  <td data-label="Memory">{bytesText(row.memoryBytes)}</td>
                  <td data-label="Tokens today">{tokensText(row.promptToday)} in · {tokensText(row.outputToday)} out</td>
                  <td data-label="Cost today">{dollarsText(row.costToday)}</td>
                  <td data-label="Cost this month">{dollarsText(row.costMonth)}</td>
                  <td data-label="Model">{row.model} ({row.provider})</td>
                </tr>
              ))}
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
