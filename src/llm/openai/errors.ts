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

export const PLAN_USED_UP = "Your ChatGPT plan's limit for desk is used up. Manage usage: chatgpt.com/settings/usage";
export const PLAN_NOT_ELIGIBLE = "ChatGPT won't let desk use this account's plan. On a Business workspace, an admin allows it under Admin Console, Tenant settings, External access.";
// session.ts has the same words; importing them from there would make a cycle.
const SIGN_IN_AGAIN = "Sign in to ChatGPT again in Settings, Model providers.";
const UNAVAILABLE = ["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"];
const GRANT_REFUSED = ["subscription_sharing_invalid_user", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context"];

type ErrorBody = { message?: unknown; code?: unknown; param?: unknown };

// ChatGPT's plan route (docs/spec/chatgpt.md, "Errors"), read before the
// generic rules: a used-up plan answers 429, and retrying doesn't restore
// usage. status is undefined for an error event in the stream. A 401 is
// retried once after a refresh by provider.ts, not here.
function planError(status: number | undefined, error: ErrorBody, reason: string): LlmError | undefined {
  const { code } = error;
  const because = reason ? ` (${reason})` : "";
  if (code === "subscription_sharing_usage_limit_exceeded") return new LlmError(PLAN_USED_UP, { status, retryable: false });
  if (code === "subscription_sharing_user_not_eligible") return new LlmError(PLAN_NOT_ELIGIBLE, { status, retryable: false });
  const isUnavailable = UNAVAILABLE.includes(code as string) || status === 503;
  if (isUnavailable) return new LlmError(`ChatGPT can't check this plan's usage right now${because}.`, { status, retryable: true });
  if (code === "subscription_sharing_unsupported_capability") {
    const param = typeof error.param === "string" ? error.param.slice(0, 100) : "part of this request";
    return new LlmError(`ChatGPT's plan doesn't allow ${param} for desk.`, { status, retryable: false });
  }
  const isGrantRefused = GRANT_REFUSED.includes(code as string) || status === 401;
  if (isGrantRefused) return new LlmError(`${SIGN_IN_AGAIN}${because}`, { status, retryable: false });
  if (status === 403) return new LlmError(`ChatGPT refused this request${because}.`, { status, retryable: false });
  return undefined;
}

// A non-2xx answer; the caller reads no more than the first 5000 characters of its body.
export function httpError(status: number, bodyText: string, headers: Headers, ctx: ErrorContext): LlmError {
  let body: { error?: ErrorBody | string; detail?: unknown } = {};
  try {
    body = JSON.parse(bodyText);
  } catch {}
  const error = typeof body.error === "string" ? { message: body.error, code: undefined } : (body.error ?? {});
  // ChatGPT refuses before the stream opens with {"detail": "..."}: shown, never matched.
  const reason = reasonFrom(error.message ?? body.detail, ctx);
  const name = ctx.endpoint.name;
  const fromPlan = ctx.endpoint.kind === "chatgpt" ? planError(status, error, reason) : undefined;
  if (fromPlan) return fromPlan;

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
export function failedEventError(error: ErrorBody & { type?: unknown }, ctx: ErrorContext): LlmError {
  const reason = reasonFrom(error.message, ctx);
  const fromPlan = ctx.endpoint.kind === "chatgpt" ? planError(undefined, error, reason) : undefined;
  if (fromPlan) return fromPlan;
  if (error.code === "context_length_exceeded") return contextError(ctx);
  const isPassing = [error.code, error.type].some((kind) => kind === "server_error" || kind === "rate_limit_exceeded" || kind === "rate_limit_error");
  const words = `${ctx.endpoint.name} reported an error${reason ? `: ${reason}` : "."}${toolsHint(ctx, reason)}`;
  return new LlmError(words, { retryable: isPassing });
}
