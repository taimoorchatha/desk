// Which failed model calls are worth another try, and how long to wait first.
// Only passing trouble is retried: overload, rate limits, timeouts and dropped
// connections. Anything about the request itself would fail the same way again.
import { AnthropicError, APIConnectionError, APIError, APIUserAbortError, CredentialsError } from "@anthropic-ai/sdk";
import { LlmError } from "../llm/error.ts";
import type { RateLimitStatus } from "../pool/rate-limits.ts";

export const RETRY_DELAYS_MS = [1000, 4000, 15000];

// An error event inside a stream carries no HTTP status, only its type.
const RETRYABLE_TYPES = new Set(["overloaded_error", "api_error", "rate_limit_error", "timeout_error"]);

export function isRetryable(err: unknown): boolean {
  // Another provider's adapter says for itself (src/llm/error.ts).
  if (err instanceof LlmError) return err.retryable;
  if (err instanceof APIUserAbortError) return false;
  if (err instanceof APIConnectionError) return true;
  if (err instanceof APIError) {
    const status = err.status;
    if (status === undefined) return RETRYABLE_TYPES.has(err.type ?? "");
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }
  // Any other SDK error, such as a stream that ended early, broke mid-stream.
  // Missing credentials fail before the stream starts, every time.
  const isSdkError = err instanceof AnthropicError;
  const isMissingCredentials = err instanceof CredentialsError;
  return isSdkError && !isMissingCredentials;
}

// Whether a failure is the server saying "slow down" or "overloaded", which Activity counts.
export function rateLimitStatus(err: unknown): RateLimitStatus | undefined {
  const status = err instanceof LlmError || err instanceof APIError ? err.status : undefined;
  if (status === 429 || status === 529) return status;
  if (!(err instanceof APIError) || status !== undefined) return undefined;
  if (err.type === "rate_limit_error") return 429;
  return err.type === "overloaded_error" ? 529 : undefined;
}

// The server's retry-after header, in seconds, wins over our own schedule.
export function retryAfterMs(err: unknown): number | undefined {
  if (err instanceof LlmError) return err.retryAfterMs;
  if (!(err instanceof APIError)) return undefined;
  const header = err.headers?.get("retry-after");
  const seconds = Number(header);
  const isSeconds = header != null && header !== "" && Number.isFinite(seconds) && seconds >= 0;
  return isSeconds ? seconds * 1000 : undefined;
}

// Rejects with an AbortError when Stop fires, so a stop during a wait is a stop.
// An abort event never fires again, so a signal aborted already rejects at once.
export function waitToRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException("Stopped while waiting to retry", "AbortError"));
    }
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
