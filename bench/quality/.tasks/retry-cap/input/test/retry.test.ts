import { expect, test } from "bun:test";
import { retryDelays } from "../src/retry.ts";

test("delays double from the base", () => {
  expect(retryDelays({ attempts: 4, baseMs: 100 })).toEqual([100, 200, 400, 800]);
});
