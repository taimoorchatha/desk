import { metadataRetry, uploadRetry } from "./settings.ts";
import { type Sleep, withRetry } from "./with-retry.ts";

export type Storage = { put(name: string, bytes: Uint8Array): Promise<void>; tag(name: string, tags: string[]): Promise<void> };

export async function upload(storage: Storage, name: string, bytes: Uint8Array, tags: string[], sleep: Sleep): Promise<void> {
  await withRetry(() => storage.put(name, bytes), uploadRetry, sleep);
  if (tags.length === 0) return;
  await withRetry(() => storage.tag(name, tags), metadataRetry, sleep);
}
