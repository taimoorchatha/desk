// What a model adapter throws when a call fails for a reason the reply loop
// should know about (docs/spec/providers.md, decision 10). The message is
// plain words the owner reads as they are; retryable says whether the same
// request may work a moment later.
export class LlmError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, opts: { status?: number; retryable: boolean; retryAfterMs?: number }) {
    super(message);
    this.name = "LlmError";
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs;
  }
}
