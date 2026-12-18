// What differs between the servers that speak the Responses API: a small fixed
// table, not a package each (docs/spec/providers.md, "Server profiles").
import type { EndpointKind } from "../endpoints.ts";
import type { RequestProfile } from "./request.ts";

// Where a server says what its models can do (decision 7).
export type ModelSource = "openai" | "ollama" | "lmstudio" | "openrouter" | "ids";

export type Profile = RequestProfile & {
  name: string;
  address: string | undefined; // the preset; the owner types one for "other"
  key: "required" | "optional" | "none";
  models: ModelSource;
};

const sendsStoreOnly = { sendsStore: true, sendsInclude: false };

export const PROFILES: Record<EndpointKind, Profile> = {
  openai: { name: "OpenAI", address: "https://api.openai.com/v1", key: "required", models: "openai", systemRole: "developer", sendsStore: true, sendsInclude: true },
  ollama: { name: "Ollama", address: "http://127.0.0.1:11434/v1", key: "none", models: "ollama", systemRole: "system", ...sendsStoreOnly },
  lmstudio: { name: "LM Studio", address: "http://127.0.0.1:1234/v1", key: "none", models: "lmstudio", systemRole: "system", ...sendsStoreOnly },
  vllm: { name: "vLLM", address: "http://127.0.0.1:8000/v1", key: "optional", models: "ids", systemRole: "system", ...sendsStoreOnly },
  // Port 9931 since v0.7.0; 8080 before, and still inside its Docker images.
  llamacpp: { name: "llama.cpp", address: "http://127.0.0.1:9931/v1", key: "optional", models: "ids", systemRole: "system", ...sendsStoreOnly },
  openrouter: { name: "OpenRouter", address: "https://openrouter.ai/api/v1", key: "required", models: "openrouter", systemRole: "system", ...sendsStoreOnly },
  // Groq's Responses API is in beta and supports neither store nor include.
  groq: { name: "Groq", address: "https://api.groq.com/openai/v1", key: "required", models: "ids", systemRole: "system", sendsStore: false, sendsInclude: false },
  together: { name: "Together", address: "https://api.together.ai/v1", key: "required", models: "ids", systemRole: "system", ...sendsStoreOnly },
  other: { name: "Other", address: undefined, key: "optional", models: "ids", systemRole: "system", ...sendsStoreOnly },
};
