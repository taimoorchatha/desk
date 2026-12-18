// What went wrong with a model server's answer, in plain words and as an
// LlmError that says whether to try again (docs/spec/providers.md, decision
// 10). No text that reaches the owner, a log or an event holds the key.
import { type Endpoint, scrubKey } from "../endpoints.ts";
import { LlmError } from "../error.ts";

export type ErrorContext = { endpoint: Endpoint; model: string; apiKey: string | undefined };

const REASON_LENGTH = 300;
const CONTEXT_WORDS = /context length|context window|maximum context|too many tokens|prompt is too long|too long for the model/i;

// Scrubbed before it is cut: a cut can leave half a key that no longer matches.
function reasonFrom(message: unknown, ctx: ErrorContext): string {
  return typeof message === "string" ? scrubKey(message, ctx.apiKey).slice(0, REASON_LENGTH) : "";
}

export function connectionError(ctx: ErrorContext): LlmError {
  const host = new URL(ctx.endpoint.baseUrl).host;
  return new LlmError(`Can't reach ${ctx.endpoint.name} at ${host}. Is it running?`, { retryable: true });
}

function contextError(ctx: ErrorContext, status?: number): LlmError {
  return new LlmError(`This chat is longer than ${ctx.model}'s context. Start a new chat or pick a model with more context.`, { status, retryable: false });
}

function toolsHint(ctx: ErrorContext, reason: string): string {
  const isVllmToolError = ctx.endpoint.kind === "vllm" && /tool/i.test(reason);
  return isVllmToolError ? " Start vLLM with --enable-auto-tool-choice and --tool-call-parser." : "";
}

function retryAfter(headers: Headers): number | undefined {
  const header = headers.get("retry-after");
  const seconds = Number(header);
  const isSeconds = header !== null && header !== "" && Number.isFinite(seconds) && seconds >= 0;
  return isSeconds ? seconds * 1000 : undefined;
}

// A non-2xx answer, with its body read as far as the first 5000 characters.
export function httpError(status: number, bodyText: string, headers: Headers, ctx: ErrorContext): LlmError {
  let body: { error?: { message?: unknown; code?: unknown } | string } = {};
  try {
    body = JSON.parse(bodyText.slice(0, 5000));
  } catch {}
  const error = typeof body.error === "string" ? { message: body.error, code: undefined } : (body.error ?? {});
  const reason = reasonFrom(error.message, ctx);
  const name = ctx.endpoint.name;

  const isRefusal = status === 401 || status === 403;
  if (isRefusal && ctx.apiKey === undefined) return new LlmError(`${name} wants a key for this address.`, { status, retryable: false });
  if (isRefusal) return new LlmError(`The key for ${name} was refused${reason ? `: ${reason}` : "."}`, { status, retryable: false });

  const isTooLong = error.code === "context_length_exceeded" || ((status === 400 || status === 413) && CONTEXT_WORDS.test(reason));
  if (isTooLong) return contextError(ctx, status);

  const isPassing = status === 408 || status === 409 || status === 429 || status >= 500;
  const words = `${name} answered ${status}${reason ? `: ${reason}` : "."}${toolsHint(ctx, reason)}`;
  return new LlmError(words, { status, retryable: isPassing, retryAfterMs: isPassing ? retryAfter(headers) : undefined });
}

// A `response.failed` or `error` event. Only a server error or a rate limit is
// worth another try; anything about the request would fail the same way again.
export function failedEventError(error: { code?: unknown; type?: unknown; message?: unknown }, ctx: ErrorContext): LlmError {
  const reason = reasonFrom(error.message, ctx);
  if (error.code === "context_length_exceeded") return contextError(ctx);
  const isPassing = [error.code, error.type].some((kind) => kind === "server_error" || kind === "rate_limit_exceeded" || kind === "rate_limit_error");
  const words = `${ctx.endpoint.name} reported an error${reason ? `: ${reason}` : "."}${toolsHint(ctx, reason)}`;
  return new LlmError(words, { retryable: isPassing });
}
