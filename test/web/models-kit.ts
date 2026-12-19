// The model and provider lists live in src/web/models.ts for the whole run,
// so every test file shares them. A file that fills them with a provider's
// models empties them again, or the next file's page would think a provider
// works (status.test.tsx's fake-model banner did, in Linux's file order).
import { refreshModels, refreshProviders } from "../../src/web/models.ts";

export async function emptyModelLists(): Promise<void> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (path: string) => Response.json(path === "/api/providers" ? { presets: [], endpoints: [] } : [])) as typeof fetch;
  await refreshModels();
  await refreshProviders();
  globalThis.fetch = realFetch;
}
