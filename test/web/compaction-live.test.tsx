// While a compaction is written: the live row from compaction.live frames,
// its Stop, and the meter's menu that starts one.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { CompactingRow } from "../../src/web/packages/compaction/live.tsx";
import { ContextMeter } from "../../src/web/packages/compaction/meter.tsx";
import { StoreContext, type Store } from "../../src/web/store.ts";
import { answerWith, button, click, fakeFetch, mount, propsOf, realFetchBack, requests, storeWith, threeExchanges } from "./compaction-kit.tsx";

beforeEach(fakeFetch);
afterEach(realFetchBack);

const running = (store: Store, before = 182_000) => store.apply({ type: "compaction.live", thread: "t1", state: "running", before });
const ended = (store: Store) => store.apply({ type: "compaction.live", thread: "t1", state: "ended", before: 0 });
const row = (store: Store) => renderToStaticMarkup(<StoreContext.Provider value={store}><CompactingRow thread="t1" running={false} events={[]} /></StoreContext.Provider>);

test("the package adds /compact and, before the meter, the live row", () => {
  const pkg = builtinPackages.find((each) => each.id === "compaction")!;
  expect((pkg.slots!.command as any).slash).toBe("compact");
  const actions = pkg.slots!["composer.action"] as any[];
  expect(actions.map((each) => each.render.name)).toEqual(["CompactingRow", "ContextMeter"]);
});

test("the row shows while the frames say running, with the estimate, and goes when they end", () => {
  const store = storeWith(threeExchanges());
  expect(row(store)).toBe("");
  running(store);
  expect(row(store)).toContain("Compacting ≈182k tokens…");
  expect(row(store)).toContain(">Stop</button>");
  ended(store);
  expect(row(store)).toBe("");
});

test("only the frames' own thread shows the row", () => {
  const store = storeWith(threeExchanges());
  store.apply({ type: "compaction.live", thread: "t2", state: "running", before: 10 });
  expect(row(store)).toBe("");
});

test("a socket that syncs again drops a row whose end it may have missed", () => {
  const store = storeWith(threeExchanges());
  running(store);
  store.apply({ type: "synced", cursor: store.get().cursor });
  expect(row(store)).toBe("");
});

test("Stop asks desk to stop this chat's compaction", async () => {
  const store = storeWith(threeExchanges());
  running(store);
  const { page, done } = await mount(store, <CompactingRow thread="t1" running={false} events={[]} />);
  await click(page, "Stop");
  expect(requests).toEqual([{ url: "/api/threads/t1/compact", method: "DELETE" }]);
  await done();
});

test("a refused Stop says why", async () => {
  const store = storeWith(threeExchanges());
  running(store);
  answerWith(() => new Response("This chat isn't compacting.", { status: 409 }));
  const { page, done } = await mount(store, <CompactingRow thread="t1" running={false} events={[]} />);
  await click(page, "Stop");
  expect(page.textContent).toContain("This chat isn't compacting.");
  await done();
});

test("/compact 10% over its share says so on the row while it runs", async () => {
  const store = storeWith(threeExchanges());
  let reply: (response: Response) => void = () => {};
  answerWith(() => new Promise<Response>((resolve) => (reply = resolve)));
  const { page, done } = await mount(store, <CompactingRow thread="t1" running={false} events={[]} />);
  const { compactCommand } = await import("../../src/web/packages/compaction/commands.ts");
  const run = compactCommand.run({ store, thread: "t1" }, "10%");
  await act(async () => running(store));
  expect(page.textContent).toContain("Condensing the oldest 15%: the first turn alone is that long.");
  reply(Response.json({ outcome: "compacted", share: 15, eventId: "c1" }));
  await run;
  await done();
});

test("the meter opens a menu: Compact now, or the oldest share with its hint", async () => {
  const store = storeWith(threeExchanges());
  const { page, done } = await mount(store, <ContextMeter thread="t1" running={false} events={store.viewOf("t1")} />);
  expect(page.textContent).not.toContain("Compact now");
  await act(async () => propsOf(page, (node) => node.tagName === "button" && node.attributes?.class === "context-meter").onClick());
  expect(page.textContent).toContain("Compact now");
  expect(page.textContent).toContain("Condenses ≈30k of 65k tokens (the first 2 turns)");

  await act(async () => propsOf(page, (node) => node.tagName === "select").onChange({ target: { value: "40" } }));
  expect(page.textContent).toContain("Condenses ≈10k of 65k tokens (the first turn)");
  await click(page, "Compact the oldest");
  expect(requests.at(-1)).toMatchObject({ url: "/api/threads/t1/compact", method: "POST", body: { percent: 40 } });
  expect(propsOf(page, button("Compact now"))).toBeUndefined();
  await done();
});

test("Compact now sends no share, and a refusal opens the menu again with desk's words", async () => {
  const store = storeWith(threeExchanges());
  answerWith(() => new Response("This chat is replying. Compact when the reply ends.", { status: 409 }));
  const { page, done } = await mount(store, <ContextMeter thread="t1" running={false} events={store.viewOf("t1")} />);
  await act(async () => propsOf(page, (node) => node.tagName === "button" && node.attributes?.class === "context-meter").onClick());
  await click(page, "Compact now");
  // The open menu also reads settings.json's default for its switch.
  expect(Object.keys(requests.findLast((request) => request.url.endsWith("/compact"))!.body)).toEqual(["clientId"]);
  expect(page.textContent).toContain("This chat is replying. Compact when the reply ends.");
  await done();
});
