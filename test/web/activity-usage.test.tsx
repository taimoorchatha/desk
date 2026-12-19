// Usage per chat and model: branches add to their chat, and the month's pace is shown.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Activity, Spent } from "../../src/pool/activity.ts";
import { usageLines, UsageSection } from "../../src/web/packages/activity/usage.tsx";
import { activity, created, store } from "./activity-kit.tsx";

const spent = (promptTokens: number, outputTokens: number, costUsd: number | null): Spent => ({ promptTokens, outputTokens, costUsd });
const row = (thread: string, model: string, today: Spent, month: Spent, projection: Spent | null) => ({ thread, provider: "anthropic", model, today, month, projection });
const withRows = (...usage: Activity["usage"]): Activity => ({ ...activity, usage });

test("a branch's spend is added to its chat's, per model", () => {
  const s = store(created("t1"), created("t2", { branch: { chat: "t1", from: "t1", after: null, through: "e", how: "after" } }));
  const lines = usageLines(
    s.get(),
    withRows(row("t1", "opus", spent(10, 1, 1), spent(100, 10, 2), spent(300, 30, 6)), row("t2", "opus", spent(5, 1, 0.5), spent(50, 5, 1), spent(150, 15, 3)), row("t2", "local", spent(7, 1, null), spent(7, 1, null), null)),
  );
  const opus = lines.find((line) => line.model === "opus")!;
  expect(opus).toMatchObject({ chat: "t1", today: spent(15, 2, 1.5), month: spent(150, 15, 3), projection: spent(450, 45, 9) });
  expect(lines.find((line) => line.model === "local")).toMatchObject({ chat: "t1", month: spent(7, 1, null), projection: null });
});

test("the section shows today, the month and the pace, and says too early on the first day", () => {
  const s = store(created("t1"));
  const html = renderToStaticMarkup(<UsageSection lines={usageLines(s.get(), withRows(row("t1", "opus", spent(1500, 20, 0.5), spent(3000, 40, 1), spent(90_000, 1200, 30)), row("t1", "sonnet", spent(1, 1, 0.001), spent(1, 1, 0.001), null)))} />);
  expect(html).toContain("2k in · 20 out · $0.50");
  expect(html).toContain("90k in · 1k out · $30.00");
  expect(html).toContain("too early to tell");
  expect(html).toContain("&lt;$0.01");
  expect(renderToStaticMarkup(<UsageSection lines={[]} />)).toContain("No replies yet this month");
});

test("a usage line for the fake model says fake, and a real model still says its provider", () => {
  const s = store(created("t1"));
  const lines = usageLines(s.get(), withRows(row("t1", "fake", spent(1, 1, null), spent(1, 1, null), null), row("t1", "opus", spent(1, 1, 1), spent(1, 1, 1), null)));
  expect(lines.map((line) => `${line.model}:${line.provider}`).sort()).toEqual(["fake:fake", "opus:anthropic"]);
});
