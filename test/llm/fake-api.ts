// A stand-in for api.anthropic.com's model list: GOOD_KEY and ENV_KEY are
// accepted, any other key gets the API's 401. It records the key of every call.
// Also points HOME and the SDK's config folder at empty temp folders, so no
// test can find the real `ant` profile or anything else in the real home.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const GOOD_KEY = "sk-ant-good-0123456789";
export const ENV_KEY = "sk-ant-env-0123456789";
const ACCEPTED = [GOOD_KEY, ENV_KEY];

export function fakeApi() {
  const keysSeen: (string | null)[] = [];
  const fetch = async (_input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    // This SDK sends an API key as a bearer token; older ones used x-api-key.
    const key = headers.get("authorization")?.replace(/^Bearer /, "") ?? headers.get("x-api-key");
    keysSeen.push(key);
    if (!ACCEPTED.includes(key ?? "")) {
      const error = { type: "authentication_error", message: "invalid x-api-key" };
      return Response.json({ type: "error", error }, { status: 401 });
    }
    const model = { type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-01-01T00:00:00Z", max_input_tokens: 1000000 };
    return Response.json({ data: [model], has_more: false, first_id: model.id, last_id: model.id });
  };
  return { fetch: fetch as any, keysSeen };
}

export function useFakeHome(): { home: string; restore(): void } {
  const saved = { HOME: process.env.HOME, ANTHROPIC_CONFIG_DIR: process.env.ANTHROPIC_CONFIG_DIR };
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-home-")));
  process.env.ANTHROPIC_CONFIG_DIR = join(process.env.HOME, ".config", "anthropic");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-data-")));
  return {
    home,
    restore() {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}
