import { expect, test } from "bun:test";
import { retryDelays } from "../src/retry.ts";
import { metadataRetry } from "../src/settings.ts";
import { upload } from "../src/upload.ts";
import { withRetry } from "../src/with-retry.ts";

test("without a cap the delays keep doubling", () => {
  expect(retryDelays({ attempts: 6, baseMs: 10 })).toEqual([10, 20, 40, 80, 160, 320]);
  expect(retryDelays(metadataRetry)).toEqual([100, 200]);
});

test("withRetry returns the first success and throws the last error", async () => {
  let calls = 0;
  const flaky = async () => (++calls < 3 ? Promise.reject(new Error(`try ${calls}`)) : "ok");
  expect(await withRetry(flaky, { attempts: 3, baseMs: 1 }, async () => {})).toBe("ok");
  await expect(withRetry(async () => Promise.reject(new Error("last")), { attempts: 1, baseMs: 1 }, async () => {})).rejects.toThrow("last");
});

test("an upload without tags never tags", async () => {
  const tagged: string[] = [];
  const storage = { put: async () => {}, tag: async (name: string) => void tagged.push(name) };
  await upload(storage, "a.png", new Uint8Array(), [], async () => {});
  expect(tagged).toEqual([]);
});
