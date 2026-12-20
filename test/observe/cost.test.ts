// What a background pass costs desk's one event loop: it runs after every
// ~6,000 tokens of each chat on observational memory, so it must not walk
// the chat's whole history more than it has to. Measured as reads of the
// view's events, which, unlike time, don't depend on the machine's load.
import { expect, test } from "bun:test";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { conversationOrder } from "../../src/loop/request.ts";
import type { ObserveEventData } from "../../src/observe/events.ts";
import { observe } from "../../src/observe/observe.ts";
import { reflect } from "../../src/observe/reflect.ts";
import type { StoredEvent } from "../../src/types.ts";
import { createChat } from "../compaction/chat.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// The view, and how many times each of its events was read, on average.
function counted(view: StoredEvent[]) {
  let reads = 0;
  const proxy = new Proxy(view, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  return { view: proxy, perEvent: () => reads / view.length };
}

// 200 exchanges, observed every 10 up to the 190th.
function longChat() {
  const chat = createChat();
  const ends: string[] = [];
  for (let k = 0; k < 200; k++) ends.push(chat.exchange(`q${k}`, 100 * (k + 1)).parent!);
  for (let k = 0; k <= 190; k += 10) {
    const data: ObserveEventData["om.observed"] = { from: k === 0 ? null : ends[k - 10]!, through: ends[k]!, model: "fake", content: [{ type: "text", text: "- (12:00) [medium] Ten exchanges.", citations: null }], usage: ZERO, tokens: 1000 };
    chat.append("om.observed", data);
  }
  const deps = { llm: createFakeLlm([]), append: () => {}, eventsOf: () => chat.view(), retryDelaysMs: [] };
  return { chat, ends, deps };
}

test("a pass puts the chat in conversation order once, not once per fold", async () => {
  const { chat, ends, deps } = longChat();
  const ordering = counted(chat.view());
  conversationOrder(ordering.view);

  const pass = counted(chat.view());
  await observe(deps, { thread: "t1", view: pass.view, from: ends[190]!, through: ends[199]! });

  // Five orderings' worth was its cost when the notes, the split and each transcript ordered the chat again.
  expect(pass.perEvent()).toBeLessThan(5 * ordering.perEvent());
});

test("with the notes far under reflectAt, the reflector reads each event once and folds nothing", async () => {
  const { chat, deps } = longChat();
  const check = counted(chat.view());

  expect(await reflect(deps, { thread: "t1", view: check.view })).toBeUndefined();
  expect(check.perEvent()).toBeLessThanOrEqual(1);
});
