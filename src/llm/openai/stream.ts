// One call to a Responses server (docs/spec/providers.md, decisions 8 to 10):
// send the mapped request, show text as it arrives, and return the finished
// reply exactly as the server's `response.completed` gave it.
import { z } from "zod";
import { fetchModelServer } from "../../http/local-fetch.ts";
import type { Llm, LlmResult, ResponsesItem, Usage } from "../../types.ts";
import { type Endpoint, keyMayTravel, normalizeAddress } from "../endpoints.ts";
import { LlmError } from "../error.ts";
import { connectionError, type ErrorContext, failedEventError, httpError } from "./errors.ts";
import { type RequestProfile, toResponsesBody } from "./request.ts";
import { readSse, readTextUpTo } from "./sse.ts";

export type ResponsesOptions = {
  endpoint: Endpoint;
  profile: RequestProfile;
  // Asked before every request, so a changed key applies at once. ChatGPT's
  // sign-in may refresh its token first, so the answer can be awaited.
  apiKey: () => string | undefined | Promise<string | undefined>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

// Every field is nullish, because servers send null for what they leave out
// (OpenAI's own SDK types usage as optional). A field that fails here would
// throw away a valid reply.
// Only this much of an error answer is used, so only this much is read.
const ERROR_BODY_CHARS = 5000;

const count = z.number().nullish();
const responseSchema = z.looseObject({
  model: z.string().nullish(),
  output: z.array(z.looseObject({ type: z.string() })).nullish(),
  usage: z.looseObject({ input_tokens: count, output_tokens: count, input_tokens_details: z.looseObject({ cached_tokens: count, cache_write_tokens: count }).nullish() }).nullish(),
  incomplete_details: z.looseObject({ reason: z.string().nullish() }).nullish(),
  input_transformations: z.array(z.unknown()).nullish(),
});
const eventSchema = z.looseObject({ type: z.string(), delta: z.string().nullish(), item: z.looseObject({ type: z.string() }).nullish(), response: responseSchema.nullish() });
type Response_ = z.infer<typeof responseSchema>;

// The fields of each item type that content.ts reads. A server that gets one
// wrong would otherwise store a reply that throws for every reader, at the next
// start-up included. call_id is checked, with its own words, by checkCallIds.
const textParts = z.array(z.looseObject({ text: z.string() })).nullish();
const readableItems = new Map<string, z.ZodType>([
  ["message", z.looseObject({ content: z.array(z.looseObject({ type: z.string(), text: z.string().nullish(), refusal: z.string().nullish() })) })],
  ["function_call", z.looseObject({ name: z.string(), arguments: z.string() })],
  ["reasoning", z.looseObject({ summary: textParts, content: textParts })],
]);

function checkItemShapes(content: ResponsesItem[], name: string) {
  for (const item of content) {
    const isReadable = readableItems.get(item.type)?.safeParse(item).success ?? true;
    if (!isReadable) throw new LlmError(`${name} sent a ${item.type} item that desk can't read, so the reply was not stored.`, { retryable: false });
  }
}

// About four characters to a token, rounded up so an estimate never counts less.
const estimateTokens = (chars: number) => Math.ceil(chars / 4);

// OpenAI counts cached and cache-written tokens inside input_tokens; desk keeps them apart.
// A server that reports no counts at all would leave YOLO's spending cap
// counting nothing, so the request's and the reply's sizes stand in for them.
function usageOf(response: Response_, requestChars: number, content: ResponsesItem[]): Usage {
  const isUnreported = response.usage?.input_tokens == null && response.usage?.output_tokens == null;
  if (isUnreported) return { input: estimateTokens(requestChars), output: estimateTokens(JSON.stringify(content).length), cacheRead: 0, cacheWrite: 0 };
  const details = response.usage?.input_tokens_details;
  const cacheRead = details?.cached_tokens ?? 0;
  const cacheWrite = details?.cache_write_tokens ?? 0;
  const input = Math.max(0, (response.usage?.input_tokens ?? 0) - cacheRead - cacheWrite);
  return { input, output: response.usage?.output_tokens ?? 0, cacheRead, cacheWrite };
}

function stopReasonOf(response: Response_, content: ResponsesItem[], isIncomplete: boolean): string {
  const reason = response.incomplete_details?.reason;
  if (isIncomplete && reason === "max_output_tokens") return "max_tokens";
  if (isIncomplete && reason === "content_filter") return "refusal";
  if (isIncomplete) return reason ?? "incomplete";
  const parts = content.flatMap((item) => (item.type === "message" ? (item.content as { type: string }[]) : []));
  if (parts.some((part) => part.type === "refusal")) return "refusal";
  return content.some((item) => item.type === "function_call") ? "tool_use" : "end_turn";
}

// desk pairs each result with its call by id, so a missing or repeated id would
// pair the wrong ones. Nothing is stored when one is found.
function checkCallIds(content: ResponsesItem[], earlier: string[], name: string) {
  const seen = new Set(earlier);
  for (const item of content) {
    if (item.type !== "function_call") continue;
    const id = item.call_id;
    if (typeof id !== "string" || id === "") throw new LlmError(`${name} sent a tool call with no id, so desk can't tell which result belongs to it.`, { retryable: false });
    if (seen.has(id)) throw new LlmError(`${name} sent a tool call with an id it had already used (${id.slice(0, 40)}), so desk can't tell which result belongs to it.`, { retryable: false });
    seen.add(id);
  }
}

export function createResponsesStream(opts: ResponsesOptions): Llm["stream"] {
  const { endpoint } = opts;
  const send = opts.fetch ?? fetchModelServer;

  return async (req, onEvent, signal) => {
    // Checked again before each request: a hand edit or a restored settings
    // version must not send a key where it may not go.
    const checked = normalizeAddress(endpoint.baseUrl);
    if ("error" in checked) throw new LlmError(`The address of ${endpoint.name} isn't valid: ${checked.error}`, { retryable: false });
    const key = keyMayTravel(checked.address) ? await opts.apiKey() : undefined;
    const ctx: ErrorContext = { endpoint, model: req.model, apiKey: key };
    // The facts the chat's log pinned; none pinned, none sent.
    const { body, callIds } = toResponsesBody(req, opts.profile, req.facts ?? { efforts: [] });
    const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
    if (key) headers.authorization = `Bearer ${key}`;

    const bodyText = JSON.stringify(body);
    let res: Response;
    try {
      res = await send(`${checked.address}/responses`, { method: "POST", headers, body: bodyText, redirect: "error", signal });
    } catch (err) {
      if (signal.aborted) throw err;
      throw connectionError(ctx);
    }
    if (!res.ok) throw httpError(res.status, (await readTextUpTo(res.body, ERROR_BODY_CHARS)).text, res.headers, ctx);
    if (!res.body) throw new LlmError(`${endpoint.name} sent no reply.`, { retryable: true });

    const doneItems: ResponsesItem[] = [];
    try {
      for await (const sse of readSse(res.body)) {
        let json: unknown;
        try {
          json = JSON.parse(sse.data);
        } catch {
          continue;
        }
        // A failure is read from the raw event before the schema, so that an odd
        // shape never hides the server's reason or turns into "ended early".
        const raw = json as { type?: unknown; error?: object; response?: { error?: object } | null } | null;
        if (raw?.type === "error") throw failedEventError(raw.error ?? raw, ctx);
        if (raw?.type === "response.failed") throw failedEventError(raw.response?.error ?? {}, ctx);

        const parsed = eventSchema.safeParse(json);
        // An unknown or odd event is ignored; one desk reads must hold what it needs.
        if (!parsed.success) continue;
        const event = parsed.data;
        if (event.type === "response.output_text.delta" && event.delta) onEvent({ type: "text", delta: event.delta });
        if (event.type === "response.output_item.done" && event.item) doneItems.push(event.item);

        const isCompleted = event.type === "response.completed";
        const isIncomplete = event.type === "response.incomplete";
        if (!isCompleted && !isIncomplete) continue;
        const response = event.response ?? {};
        // The stored reply is the final response's output; a server that sends it empty gets the finished items.
        const content = response.output?.length ? (response.output as ResponsesItem[]) : doneItems;
        checkItemShapes(content, endpoint.name);
        checkCallIds(content, callIds, endpoint.name);
        const result: LlmResult = { provider: endpoint.id, model: response.model ?? req.model, content, stopReason: stopReasonOf(response, content, isIncomplete), usage: usageOf(response, bodyText.length, content) };
        if (response.input_transformations?.length) result.inputTransformations = response.input_transformations;
        return result;
      }
    } catch (err) {
      if (signal.aborted || err instanceof LlmError) throw err;
      throw new LlmError(`The connection to ${endpoint.name} dropped in the middle of the reply.`, { retryable: true });
    }
    throw new LlmError(`${endpoint.name} ended the reply before it was complete.`, { retryable: true });
  };
}
