// A long thread renders only its newest 200 events, and a reader scrolled up
// keeps the rows they are reading.
import { expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function message(): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  const data = { text: `[m${String(cursor).padStart(4, "0")}]`, clientId: `c${cursor}` };
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type: "msg.user", v: 1, at, epoch: 0, data, cursor };
}

// The messages on screen, oldest first, by the label each one's text carries.
function labels(container: any): string[] {
  return container.textContent.match(/\[m\d{4}\]/g) ?? [];
}

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

// The first element whose React props have `prop`, depth first.
function withProp(node: any, prop: string): any {
  if (node.nodeType === 1 && reactProps(node)?.[prop]) return node;
  for (const child of node.childNodes) {
    const found = withProp(child, prop);
    if (found) return found;
  }
  return null;
}

async function mounted(check: (container: any, store: Store) => Promise<void>) {
  const store = createStore();
  for (let i = 0; i < 1000; i++) store.apply({ type: "event", event: message() });
  store.apply({ type: "synced", cursor });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const chat = (
      <StoreContext.Provider value={store}>
        <Chat store={store} thread="t1" autoFocus={false} />
      </StoreContext.Provider>
    );
    await act(async () => root.render(chat));
    await check(dom.container, store);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

test("a 1,000-event thread renders its newest 200, and Show earlier adds 200 more", async () => {
  await mounted(async (container) => {
    const shown = labels(container);
    expect(shown).toHaveLength(200);
    expect(shown.at(-1)).toBe(`[m${String(cursor).padStart(4, "0")}]`);
    const earlier = withProp(container, "onClick");
    expect(earlier.textContent).toBe("Show earlier messages");
    await act(async () => reactProps(earlier).onClick());
    expect(labels(container)).toHaveLength(400);
  });
});

test("scrolled up, a new event drops no row above; at the bottom, the window slides", async () => {
  await mounted(async (container, store) => {
    const first = labels(container)[0];
    const scroll = (top: number) => reactProps(withProp(container, "onScroll")).onScroll({ currentTarget: { scrollHeight: 5000, scrollTop: top, clientHeight: 500 } });
    scroll(0);
    await act(async () => store.apply({ type: "event", event: message() }));
    expect(labels(container)[0]).toBe(first);
    expect(labels(container)).toHaveLength(201);

    scroll(4500);
    await act(async () => store.apply({ type: "event", event: message() }));
    expect(labels(container)[0]).not.toBe(first);
    expect(labels(container)).toHaveLength(200);
  });
});
