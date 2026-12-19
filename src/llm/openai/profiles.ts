// What differs between the servers that speak the Responses API: a small fixed
// table, not a package each (docs/spec/providers.md, "Server profiles").
import { CHATGPT_ADDRESS, type EndpointKind } from "../endpoints.ts";
import type { RequestProfile } from "./request.ts";

// Where a server says what its models can do (decision 7).
export type ModelSource = "openai" | "ollama" | "lmstudio" | "openrouter" | "chatgpt" | "ids";

export type Profile = RequestProfile & {
  name: string;
  address: string | undefined; // the preset; the owner types one for "other"
  key: "required" | "optional" | "none" | "signin";
  models: ModelSource;
};

const sendsStoreOnly = { sendsStore: true, sendsInclude: false };

// Until the sign-in lands (docs/spec/chatgpt.md), nothing may send such an
// endpoint a request: its address is OpenAI's own, where an API key is also
// held, and that key must never be billed for a chat labelled ChatGPT.
export const SIGN_IN_FIRST = "Sign in to ChatGPT in Settings, Model providers.";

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
  // Signed in with the owner's ChatGPT plan; the route takes tools only in a namespace and refuses max_output_tokens.
  chatgpt: { name: "ChatGPT", address: CHATGPT_ADDRESS, key: "signin", models: "chatgpt", systemRole: "developer", sendsStore: true, sendsInclude: true, toolNamespace: "desk", sendsMaxOutput: false },
};

export const usesSignIn = (endpoint: { kind: EndpointKind }) => PROFILES[endpoint.kind].key === "signin";
