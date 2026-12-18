// Activity's sections, rendered as text, never as HTML.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Activity } from "../../src/pool/activity.ts";
import type { PoolState } from "../../src/types.ts";
import { chatRows, serviceRows } from "../../src/web/packages/activity/rows.ts";
import { usageLines, UsageSection } from "../../src/web/packages/activity/usage.tsx";
import { ChatsSection, NowSection, RateLimitsSection, ServicesSection } from "../../src/web/packages/activity/sections.tsx";
import { activity, created, noPriceSpent, started, store, T0 } from "./activity-kit.tsx";

test("the sections write the numbers with units, and the rate limits per model", () => {
  const s = store(created("t1"));
  s.get().threads.get("t1")!.running = true;
  const chats = renderToStaticMarkup(<ChatsSection rows={chatRows(s.get(), activity)} activity={activity} />);
  expect(chats).toContain("2.0M in · 40k out");
  expect(chats).toContain("$1.25");
  expect(chats).toContain("anthropic checked 2026-12-18");
  expect(renderToStaticMarkup(<RateLimitsSection activity={activity} />)).toContain("claude-opus-5-5: 2 retries after a 429");
  expect(renderToStaticMarkup(<RateLimitsSection activity={null} />)).toContain("No 429 or 529 retries");
});

test("a model with no price shows tokens and says no price, never a zero", () => {
  const noPrice: Activity = { ...activity, pricesChecked: {}, usage: [{ ...activity.usage[0]!, today: noPriceSpent, month: noPriceSpent }] };
  const s = store(created("t1"));
  s.get().threads.get("t1")!.running = true;
  const html = renderToStaticMarkup(<ChatsSection rows={chatRows(s.get(), noPrice)} activity={noPrice} />);
  expect(html).toContain("no price");
  expect(html).not.toContain("$0.00");
});

test("a chat's title and a command's words are text, never HTML", () => {
  const s = store(created("t1", { title: "<img src=x onerror=alert(1)>" }), started("t1", "c1", "<script>x</script>", T0));
  s.get().threads.get("t1")!.running = true;
  const html = renderToStaticMarkup(
    <>
      <ChatsSection rows={chatRows(s.get(), null)} activity={null} />
      <ServicesSection rows={serviceRows(s.get(), null, T0 + 120_000)} />
    </>,
  );
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;img");
});

test("Now says the strain in words with the machine's facts", () => {
  const pool: PoolState = { type: "pool.state", strain: "busy", reason: "CPU is busy", deskPercent: 1, totalPercent: 1, memoryPercent: 1, commands: 0, cores: {} };
  const machine = { logicalCores: 8, performanceCores: 4, efficiencyCores: 4, memoryUsedBytes: 12 * 1024 ** 3, memoryTotalBytes: 16 * 1024 ** 3, swapUsedBytes: 0, freeDisk: [{ path: "/home", freeBytes: 50 * 1024 ** 3 }], onBattery: true, heat: "nominal", cpu: { machine: 4, desk: 0.5, commands: 1.5, others: 2 } };
  const html = renderToStaticMarkup(<NowSection pool={pool} machine={machine} />);
  for (const text of ["busy · CPU is busy", "8 (4 performance, 4 efficiency)", "12.0 GB of 16.0 GB used", "50.0 GB at /home", "on battery"]) expect(html).toContain(text);
});

// The narrow page shows each figure under its column's heading, taken from data-label (activity.css)
test("every figure cell after the title carries its column's heading", () => {
  const s = store(created("t1"));
  s.get().threads.get("t1")!.running = true;
  const html = renderToStaticMarkup(
    <>
      <ChatsSection rows={chatRows(s.get(), activity)} activity={activity} />
      <UsageSection lines={usageLines(s.get(), activity)} />
    </>,
  );
  for (const table of html.split("<table").slice(1)) {
    const headings = [...table.matchAll(/<th>(.*?)<\/th>/g)].map((match) => match[1]);
    const labels = [...table.split("<tbody>")[1]!.matchAll(/<td( data-label="(.*?)")?>/g)].map((match) => match[2]);
    expect(labels).toEqual([undefined, ...headings.slice(1)]);
  }
});
