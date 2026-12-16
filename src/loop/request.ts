// The only producer of model input. It must stay pure: the same events give the
// same bytes, and appending an exchange only adds to the end, so the provider's
// prompt cache keeps hitting on everything said before.
import type Anthropic from "@anthropic-ai/sdk";
import type { EventData, LlmRequest, StoredEvent } from "../types.ts";

// Message events in conversation order. A reply sits right after the message it
// answered (its parent), even if a user message was stored while it streamed:
// the API rejects history that differs from what the model saw when it thought.
export function conversationOrder(events: StoredEvent[]): StoredEvent[] {
  const messageIds = new Set(events.filter(isMessage).map((event) => event.id));
  const repliesByParent = new Map<string, StoredEvent[]>();
  const roots: StoredEvent[] = [];
  for (const event of events.filter(isMessage)) {
    const placedByParent = event.type === "msg.assistant" && messageIds.has(event.parent ?? "");
    if (!placedByParent) {
      roots.push(event);
      continue;
    }
    const siblings = repliesByParent.get(event.parent!) ?? [];
    siblings.push(event);
    repliesByParent.set(event.parent!, siblings);
  }

  const ordered: StoredEvent[] = [];
  function place(event: StoredEvent) {
    ordered.push(event);
    for (const reply of repliesByParent.get(event.id) ?? []) place(reply);
  }
  for (const event of roots) place(event);
  return ordered;
}

function isMessage(event: StoredEvent): boolean {
  return event.type === "msg.user" || event.type === "msg.assistant";
}

export function buildRequest(events: StoredEvent[], opts: { maxTokens: number }): LlmRequest {
  const created = events.find((event) => event.type === "thread.created");
  if (!created) throw new Error("thread has no thread.created event");
  const thread = created.data as EventData["thread.created"];

  const messages: Anthropic.MessageParam[] = [];
  for (const event of conversationOrder(events)) {
    if (event.type === "msg.assistant") {
      const data = event.data as EventData["msg.assistant"];
      // The API rejects an empty assistant turn.
      if (data.content.length === 0) continue;
      messages.push({ role: "assistant", content: data.content });
      continue;
    }

    // Roles must alternate, so user messages with no reply between them merge.
    const text = (event.data as EventData["msg.user"]).text;
    const block: Anthropic.TextBlockParam = { type: "text", text };
    const previous = messages.at(-1);
    if (previous?.role === "user") {
      (previous.content as Anthropic.ContentBlockParam[]).push(block);
      continue;
    }
    messages.push({ role: "user", content: [block] });
  }

  return {
    model: thread.model,
    effort: thread.effort,
    system: thread.system,
    messages,
    tools: thread.tools ?? [],
    maxTokens: opts.maxTokens,
  };
}
