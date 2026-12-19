import { expect, test } from "bun:test";
import { CHATGPT_ADDRESS, ENDPOINT_KINDS, endpointSchema, isLoopbackHost, normalizeAddress } from "../../../src/llm/endpoints.ts";
import { OPENAI_EFFORT_MESSAGE_MODELS, openAiModelInfo } from "../../../src/llm/openai/models.ts";
import { PROFILES } from "../../../src/llm/openai/profiles.ts";
import { takesEffortMessages } from "../../../src/llm/providers.ts";

test("every endpoint kind has a profile, and each preset is already a normalized address", () => {
  expect(Object.keys(PROFILES).sort()).toEqual([...ENDPOINT_KINDS].sort());
  for (const profile of Object.values(PROFILES)) {
    if (profile.address === undefined) continue;
    expect(normalizeAddress(profile.address)).toEqual({ address: profile.address });
  }
});

test("local presets sit on 127.0.0.1 and need no key; hosted ones need one and use https", () => {
  for (const kind of ["ollama", "lmstudio", "vllm", "llamacpp"] as const) expect(isLoopbackHost(new URL(PROFILES[kind].address!).hostname)).toBe(true);
  for (const kind of ["openai", "openrouter", "groq", "together"] as const) {
    expect(PROFILES[kind].key).toBe("required");
    expect(PROFILES[kind].address).toStartWith("https://");
  }
  expect(PROFILES.ollama.key).toBe("none");
});

test("only ChatGPT signs in, takes tools in the \"desk\" namespace and sends no output limit", () => {
  const namespaced = Object.entries(PROFILES).filter(([, profile]) => profile.toolNamespace !== undefined).map(([kind]) => kind);
  const withoutLimit = Object.entries(PROFILES).filter(([, profile]) => profile.sendsMaxOutput === false).map(([kind]) => kind);

  expect(namespaced).toEqual(["chatgpt"]);
  expect(withoutLimit).toEqual(["chatgpt"]);
  expect(PROFILES.chatgpt).toMatchObject({ key: "signin", toolNamespace: "desk", address: CHATGPT_ADDRESS, systemRole: "developer", sendsStore: true, sendsInclude: true });
  expect(Object.values(PROFILES).filter((profile) => profile.key === "signin")).toHaveLength(1);
});

test("only OpenAI is told to developer-role its system message and to include encrypted reasoning; Groq gets neither store nor include", () => {
  const withInclude = Object.entries(PROFILES).filter(([, profile]) => profile.sendsInclude).map(([kind]) => kind);
  const withDeveloper = Object.entries(PROFILES).filter(([, profile]) => profile.systemRole === "developer").map(([kind]) => kind);

  expect(withInclude).toEqual(["openai", "chatgpt"]);
  expect(withDeveloper).toEqual(["openai", "chatgpt"]);
  expect(PROFILES.groq).toMatchObject({ sendsStore: false, sendsInclude: false });
  expect(PROFILES.openrouter.sendsStore).toBe(true);
});

test("OpenAI's table gives limits and efforts; an unknown gpt- id is offered with a note, other ids are left out", () => {
  expect(openAiModelInfo("gpt-6.2-sol")).toMatchObject({ name: "GPT-6.2 Sol", contextWindow: 1_050_000, maxOutput: 128_000, tools: "native", vision: true });
  expect(openAiModelInfo("gpt-6.2-sol")!.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(openAiModelInfo("gpt-7-nova")).toEqual({ id: "gpt-7-nova", name: "gpt-7-nova", contextWindow: 0, efforts: [], tools: "unknown", note: "Not yet known to desk." });
  expect(openAiModelInfo("text-embedding-3-small")).toBeUndefined();
});

test("configuration_update is marked for the two models with an example, and only on OpenAI", () => {
  expect([...OPENAI_EFFORT_MESSAGE_MODELS].sort()).toEqual(["gpt-6-astra", "gpt-6.3-astra"]);
  expect(takesEffortMessages("openai", "gpt-6.3-astra")).toBe(true);
  expect(takesEffortMessages("openai", "gpt-6.2-sol")).toBe(false);
});

test("a chatgpt endpoint is accepted only with its own id and address", () => {
  const chatgpt = { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: CHATGPT_ADDRESS };

  expect(endpointSchema.safeParse(chatgpt).success).toBe(true);
  expect(endpointSchema.safeParse({ ...chatgpt, baseUrl: `${CHATGPT_ADDRESS}/` }).success).toBe(true);
  for (const wrong of [{ baseUrl: "https://evil.example/v1" }, { baseUrl: "http://127.0.0.1:9000/v1" }, { baseUrl: "https://api.openai.com/v2" }, { id: "chatgpt-2" }, { id: "work" }]) {
    expect(endpointSchema.safeParse({ ...chatgpt, ...wrong }).success).toBe(false);
  }
  expect(endpointSchema.safeParse({ ...chatgpt, id: "work", kind: "openai" }).success).toBe(true);
});
