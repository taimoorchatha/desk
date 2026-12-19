import type { FeatureNote } from "../../../awareness/notes.ts";

export const settingsNote: FeatureNote = {
  package: "settings",
  topic: "settings",
  line: "Settings: providers and keys, new-chat defaults, tools, packages and guard rails.",
  help:
    "Settings (Mod+K, then Settings) has Model providers (Anthropic, OpenAI, OpenRouter, Ollama, LM Studio and other OpenAI-style servers, with their keys), New threads (default model, effort, folder, title, system prompt, which tools and packages are on, and earlier versions to restore), guard rails, appearance, signed-in browsers and the connection. Every save keeps the previous version. The model picker under the message box switches this chat's model within its provider; another provider needs a new chat.",
};
