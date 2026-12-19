// What each chat has spent this month on each model, and where the month is
// heading at that pace. A chat's branches and subtasks are added to it.
import type { Activity, Spent } from "../../../pool/activity.ts";
import { type ClientState, threadLabel } from "../../store.ts";
import { dollarsText, providerLabel, tokensText } from "./format.ts";

export type UsageLine = { chat: string; label: string; provider: string; model: string; today: Spent; month: Spent; projection: Spent | null };

const noSpent = (): Spent => ({ promptTokens: 0, outputTokens: 0, costUsd: null });

// A model with no price adds no cost, and a sum with none priced has no cost to show.
function add(total: Spent, more: Spent): Spent {
  const costUsd = total.costUsd === null && more.costUsd === null ? null : (total.costUsd ?? 0) + (more.costUsd ?? 0);
  return { promptTokens: total.promptTokens + more.promptTokens, outputTokens: total.outputTokens + more.outputTokens, costUsd };
}

export function usageLines(state: ClientState, activity: Activity | null): UsageLine[] {
  const lines = new Map<string, UsageLine>();
  for (const row of activity?.usage ?? []) {
    const chat = state.threads.get(row.thread)?.chat ?? row.thread;
    const key = `${chat}\0${row.provider}\0${row.model}`;
    const line = lines.get(key) ?? { chat, label: threadLabel(state, chat) ?? chat, provider: providerLabel(row.provider, row.model), model: row.model, today: noSpent(), month: noSpent(), projection: null };
    lines.set(key, {
      ...line,
      today: add(line.today, row.today),
      month: add(line.month, row.month),
      projection: row.projection ? add(line.projection ?? noSpent(), row.projection) : line.projection,
    });
  }
  const size = (line: UsageLine) => line.month.promptTokens + line.month.outputTokens;
  return [...lines.values()].sort((a, b) => size(b) - size(a));
}

const tokens = (spent: Spent) => `${tokensText(spent.promptTokens)} in · ${tokensText(spent.outputTokens)} out`;

export function UsageSection({ lines }: { lines: UsageLine[] }) {
  return (
    <section className="activity-section">
      <h2>Usage this month</h2>
      {lines.length === 0 ? (
        <p className="activity-empty">No replies yet this month.</p>
      ) : (
        <div className="activity-scroll">
          <table className="activity-table">
            <thead>
              <tr>
                <th>Chat</th><th>Model</th><th>Today</th><th>This month</th><th>At this pace, the month</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={`${line.chat}-${line.provider}-${line.model}`}>
                  <td><a href={`#t-${line.chat}`}>{line.label}</a></td>
                  <td data-label="Model">{line.model} ({line.provider})</td>
                  <td data-label="Today">{tokens(line.today)} · {dollarsText(line.today.costUsd)}</td>
                  <td data-label="This month">{tokens(line.month)} · {dollarsText(line.month.costUsd)}</td>
                  <td data-label="At this pace, the month">{line.projection ? `${tokens(line.projection)} · ${dollarsText(line.projection.costUsd)}` : "too early to tell"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
