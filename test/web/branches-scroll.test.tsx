// Stepping the switcher keeps the parting point where it was on screen.
import { expect, test } from "bun:test";
import { act } from "react";
import { browserOn, forked, mount, propsOf } from "./branches-kit.tsx";

browserOn("#t-t2");

test("the next thread's switcher is scrolled back to the offset the stepped one had", async () => {
  const { page, done } = await mount(forked());
  const fake = Object.getPrototypeOf(page);
  const saved = { closest: fake.closest, rect: fake.getBoundingClientRect };
  const scroller = { scrollTop: 0, getBoundingClientRect: () => ({ top: 100 }) };
  let switcherTop = 250;
  fake.closest = () => scroller;
  fake.getBoundingClientRect = () => ({ top: switcherTop });
  try {
    const previous = (node: any) => node.tagName === "button" && node.attributes["aria-label"] === "Previous branch";
    await act(async () => propsOf(page, previous).onClick());
    // It was 150 below the top of the chat's scroll area; the new thread's switcher is 300 below it.
    switcherTop = 400;
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
    expect(scroller.scrollTop).toBe(150);
  } finally {
    Object.assign(fake, { closest: saved.closest, getBoundingClientRect: saved.rect });
    await done();
  }
});
