// Activity adds the chats under a chat into its row, with one folded sub-row each.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { Activity } from "../../src/pool/activity.ts";
import { chatRows } from "../../src/web/packages/activity/rows.ts";
import { ChatsSection } from "../../src/web/packages/activity/sections.tsx";
import { StoreContext } from "../../src/web/store.ts";
import { activity, created, event, store } from "./activity-kit.tsx";
import { find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const spent = (promptTokens: number, outputTokens: number, costUsd: number | null) => ({ promptTokens, outputTokens, costUsd });
const usage = (thread: string, tokens: number, cost: number) => ({ thread, provider: "anthropic", model: "m", today: spent(tokens, tokens / 10, cost), month: spent(tokens, tokens / 10, cost * 2), projection: null });
const family: Activity = {
  ...activity,
  commands: {},
  usage: [usage("a", 10_000, 1), usage("b", 20_000, 2), usage("b2", 1_000, 0.25), usage("c", 5_000, 0.5), usage("d", 3_000, 0.25), usage("z", 99_000, 9)],
};
const under = (parent: string, by = "model") => ({ parent: { thread: parent, by, depth: 1 } });
const running = (thread: string) => event(thread, "execution.started", { executionId: `x-${thread}` });

let dom: ReturnType<typeof installDom>;
let root: any;
afterEach(async () => {
  await act(async () => root?.unmount());
  dom?.uninstall();
});

test("a chat's row adds in the chats under it, and folding it open shows one sub-row per chat it started", async () => {
  const s = store(
    created("a"), running("a"),
    created("b", { title: "Child b", ...under("a") }), running("b"),
    created("b2", { branch: { chat: "b", from: "b", after: null } }),
    created("c", { title: "Grandchild", ...under("b") }),
    created("d", { title: "Agent", ...under("a", "workflow") }),
    created("z"),
  );
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  const section = <ChatsSection rows={chatRows(s.get(), family)} activity={family} />;
  await act(async () => root.render(<StoreContext.Provider value={s}>{section}</StoreContext.Provider>));

  const rows = () => findAll(dom.container, (node) => node.tagName === "tr").slice(1).map((row) => row.textContent);
  // b runs too, but its row folds into a's; z spent but isn't running.
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toContain("39k in · 4k out");
  expect(rows()[0]).toContain("$4.00");
  expect(rows()[0]).toContain("$8.00");

  const fold = find(dom.container, (node) => node.tagName === "button");
  expect(fold.textContent).toBe("▸ 2 chats");
  await act(async () => reactProps(fold).onClick());
  const subs = rows().slice(1);
  expect(subs).toHaveLength(2);
  expect(subs.find((row) => row.includes("Child b"))).toContain("running");
  expect(subs.find((row) => row.includes("Child b"))).toContain("26k in");
  expect(subs.find((row) => row.includes("Child b"))).toContain("$2.75");
  expect(subs.find((row) => row.includes("Agent"))).toContain("idle");
});

test("a running chat whose parent is idle keeps its own row", async () => {
  const s = store(created("a"), created("b", { title: "Child b", ...under("a") }), running("b"));
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  const section = <ChatsSection rows={chatRows(s.get(), family)} activity={family} />;
  await act(async () => root.render(<StoreContext.Provider value={s}>{section}</StoreContext.Provider>));
  const rows = findAll(dom.container, (node) => node.tagName === "tr").slice(1);
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain("Child b");
  expect(rows[0].textContent).toContain("20k in");
});
