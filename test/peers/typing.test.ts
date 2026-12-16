import { expect, test } from "bun:test";
import { createTyping } from "../../src/peers/typing.ts";
import { startDesk } from "../http/server.ts";

test("typing holds a chat until its last frame lapses, and any connection typing holds it", async () => {
  const lapsed: string[] = [];
  const typing = createTyping((thread) => lapsed.push(thread), 100);
  const [tab1, tab2] = [{}, {}];
  typing.typed(tab1, "b");
  typing.typed(tab2, "b");
  expect(typing.isTyping("b")).toBe(true);
  typing.closed(tab1);
  expect(typing.isTyping("b")).toBe(true);
  expect(lapsed).toEqual([]);
  await Bun.sleep(60);
  typing.typed(tab2, "b");
  await Bun.sleep(60);
  expect(typing.isTyping("b")).toBe(true);
  for (let i = 0; i < 100 && typing.isTyping("b"); i++) await Bun.sleep(5);
  expect(typing.isTyping("b")).toBe(false);
  expect(lapsed).toEqual(["b"]);
});

test("the live socket's typing frame marks the chat, and closing the socket drops it and wakes the chat", async () => {
  const desk = startDesk();
  const options = { headers: desk.headers } as unknown as string[];
  const ws = new WebSocket(`ws://${desk.host}/api/live`, options);
  await new Promise((resolve) => (ws.onopen = resolve));
  ws.send(JSON.stringify({ type: "hello", after: 0 }));
  ws.send(JSON.stringify({ type: "typing", thread: "b" }));
  ws.send(JSON.stringify({ type: "typing", thread: "" }));
  for (let i = 0; i < 200 && !desk.typing.isTyping("b"); i++) await Bun.sleep(5);
  expect(desk.typing.isTyping("b")).toBe(true);
  ws.close();
  for (let i = 0; i < 200 && desk.typing.isTyping("b"); i++) await Bun.sleep(5);
  expect(desk.typing.isTyping("b")).toBe(false);
  expect(desk.started).toEqual(["b"]);
  desk.stop();
});
