import { type RetryOptions, retryDelays } from "./retry.ts";

export type Sleep = (ms: number) => Promise<void>;

// Tries once, then once more after each delay. The last error is the one thrown.
export async function withRetry<T>(call: () => Promise<T>, options: RetryOptions, sleep: Sleep): Promise<T> {
  let lastError: unknown;
  for (const delay of [0, ...retryDelays(options)]) {
    if (delay > 0) await sleep(delay);
    try {
      return await call();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
