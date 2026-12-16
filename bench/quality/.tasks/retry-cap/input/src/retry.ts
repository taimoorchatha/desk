export type RetryOptions = { attempts: number; baseMs: number };

// The wait before each retry: the base, then doubling, so a struggling server gets room.
export function retryDelays(options: RetryOptions): number[] {
  const delays: number[] = [];
  for (let attempt = 0; attempt < options.attempts; attempt++) delays.push(options.baseMs * 2 ** attempt);
  return delays;
}
