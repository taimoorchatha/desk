import { expect, test } from "bun:test";
import { heavyChatCount } from "./heavy-chats.ts";

test("off CI, six heavy chats whatever the cores", () => {
  expect(heavyChatCount({}, 2)).toBe(6);
  expect(heavyChatCount({}, 16)).toBe(6);
  expect(heavyChatCount({ CI: "" }, 2)).toBe(6);
});

test("on CI, the heavy chats follow the cores, between 4 and 6, so every kind of chat runs", () => {
  expect(heavyChatCount({ CI: "true" }, 1)).toBe(4);
  expect(heavyChatCount({ CI: "true" }, 2)).toBe(4);
  expect(heavyChatCount({ CI: "true" }, 5)).toBe(5);
  expect(heavyChatCount({ CI: "true" }, 16)).toBe(6);
});
