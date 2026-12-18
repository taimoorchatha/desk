// Activity is a package with a page, and the meter opens it.
import { expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityPage } from "../../src/web/packages/activity/page.tsx";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { PoolMeter } from "../../src/web/packages/pool/meter.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { activity } from "./activity-kit.tsx";
import { installDom } from "./dom.ts";

test("Activity is a built-in package with a page, and the meter links to it", () => {
  expect(builtinPackages.map((pkg) => pkg.id)).toContain("activity");
  const s = createStore();
  s.apply({ type: "pool.state", strain: "calm", reason: "", deskPercent: 1, totalPercent: 1, memoryPercent: 1, commands: 0, cores: {} });
  const meter = renderToStaticMarkup(
    <StoreContext.Provider value={s}>
      <PoolMeter store={s} status={null} page={null} />
    </StoreContext.Provider>,
  );
  expect(meter).toContain('href="#activity"');
});

test("the page reads /api/activity when it opens, and says so when desk can't answer", async () => {
  const realFetch = globalThis.fetch;
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const s = createStore();
  const show = () => act(async () => root.render(<StoreContext.Provider value={s}><ActivityPage /></StoreContext.Provider>));
  try {
    globalThis.fetch = (async (_url: string) => Response.json(activity)) as unknown as typeof fetch;
    await show();
    expect(dom.container.textContent).toContain("claude-opus-5-5: 2 retries after a 429");
    await act(async () => root.unmount());

    globalThis.fetch = (async (_url: string) => new Response("no", { status: 500 })) as unknown as typeof fetch;
    const failed = createRoot(dom.container);
    await act(async () => failed.render(<StoreContext.Provider value={s}><ActivityPage /></StoreContext.Provider>));
    expect(dom.container.textContent).toContain("Can't read the machine's numbers");
    await act(async () => failed.unmount());
  } finally {
    globalThis.fetch = realFetch;
    dom.uninstall();
  }
});
