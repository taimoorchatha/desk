// Sizes as the file list shows them.
export function formatBytes(bytes: number): string {
  return `${bytes} B`;
}

export function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
