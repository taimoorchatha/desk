import type { RetryOptions } from "./retry.ts";

// Uploads go to a flaky storage service, so they try hard before giving up.
export const uploadRetry: RetryOptions = { attempts: 8, baseMs: 250 };

export const metadataRetry: RetryOptions = { attempts: 2, baseMs: 100 };
