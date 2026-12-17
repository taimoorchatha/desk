// What postJson shows the owner when desk refuses.
import { afterEach, expect, test } from "bun:test";
import { postJson } from "../../src/web/api.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function answerWith(body: string, status: number) {
  globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
}

test("a refusal shows the server's own words", async () => {
  answerWith(JSON.stringify({ error: "No such thread" }), 404);
  await expect(postJson("/api/x", {})).rejects.toThrow("No such thread");
});

test("an HTML page in place of an answer is never shown, only a short error", async () => {
  answerWith("<!doctype html><title>desk</title><p>desk failed to start</p>", 503);
  const err = await postJson("/api/x", {}).catch((e) => e);
  expect(String(err)).toBe("desk isn't answering right now. Is it running?");
});

test("an HTML error page from a desk that answered with a 500 does not claim desk is down", async () => {
  answerWith("<!doctype html><title>Error</title>", 500);
  const err = await postJson("/api/x", {}).catch((e) => e);
  expect(String(err)).toBe("desk answered with an error page (HTTP 500); its terminal says why");
});

test("an error that is not a string falls back to the body instead of throwing a TypeError", async () => {
  answerWith(JSON.stringify({ error: { code: 7 } }), 400);
  const err = await postJson("/api/x", {}).catch((e) => e);
  expect(err.constructor.name).toBe("DeskError");
  expect(String(err)).toBe('{"error":{"code":7}}');
});
