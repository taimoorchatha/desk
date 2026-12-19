import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { waitingMessages } from "../../src/peers/release.ts";
import { eventsAfter, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import { peerDesk, readIt, workspaceDir } from "./desk.ts";

afterEach(() => delete (globalThis as any).location);

test("a redacted released message stays another chat's: not waiting, not the owner's bubble, not released again", async () => {
  const desk = peerDesk();
  const w = workspaceDir();
  desk.chat("a", w);
  desk.chat("b", w);
  desk.script("a", { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: "hello from A" } }] }, { text: "sent" });
  desk.script("b", readIt, { text: "got it" });
  desk.say("a", "tell B hello");
  await desk.until(() => desk.events("b", "msg.assistant").length === 2);
  await desk.allIdle("a", "b");
  const released = threadEvents(desk.db, "b").find((event) => event.type === "msg.user")!;
  redact(desk.db, "node-a", desk.clock, released, "leak");

  expect(waitingMessages(threadEvents(desk.db, "b"))).toEqual([]);

  const store = createStore();
  for (const event of eventsAfter(desk.db, 0)) store.apply({ type: "event", event });
  (globalThis as any).location = { hash: "#t-b" };
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).not.toContain('class="msg user"');
  expect(html).not.toContain("waits until this chat is free");

  desk.replies().wake("b");
  await desk.allIdle("b");
  expect(desk.events("b", "execution.started")).toHaveLength(1);
});
