// The model list the UI holds.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tryConnect } from "../../src/web/packages/connect.tsx";

const realFetch = globalThis.fetch;

beforeEach(() => {
  const browser = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    history: { replaceState() {} },
  };
  Object.assign(globalThis, browser);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ["matchMedia", "history"]) delete (globalThis as any)[name];
});

test("connecting fetches the model list again", async () => {
  const fetched: string[] = [];
  const models = [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low"] }];
  globalThis.fetch = (async (path: string) => {
    fetched.push(path);
    if (path === "/api/models") return Response.json(models);
    return Response.json({ llm: "anthropic", provider: "anthropic", keySource: "ant-profile" });
  }) as any;

  expect(await tryConnect("/api/credentials/check", {})).toBeNull();

  expect(fetched).toEqual(["/api/credentials/check", "/api/models"]);
});
