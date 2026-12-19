// How Activity writes numbers: short, and always with a unit.
const GB = 1024 ** 3;
const MB = 1024 ** 2;

export function tokensText(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

// null is a model with no known price: no number at all, never a guessed zero
export function dollarsText(dollars: number | null): string {
  if (dollars === null) return "no price";
  if (dollars > 0 && dollars < 0.01) return "<$0.01";
  return `$${dollars.toFixed(2)}`;
}

// The fake model's usage is stored under "anthropic", the default provider, so
// the model's id is what tells it apart.
export function providerLabel(provider: string, model: string): string {
  return model === "fake" && provider === "anthropic" ? "fake" : provider;
}

export function bytesText(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  return `${Math.round(bytes / MB)} MB`;
}

export function durationText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return `${Math.max(Math.round(ms / 1000), 0)} s`;
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
