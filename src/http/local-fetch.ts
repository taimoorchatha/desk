// The fetch for requests to a model server. Bun's fetch sends even a request to
// 127.0.0.1 through http_proxy when the environment sets one, and NO_PROXY=localhost
// doesn't match once desk has rewritten localhost to 127.0.0.1. A key meant for
// this machine must never leave it, so a loopback address skips the proxy.
import { isLoopbackHost } from "../llm/endpoints.ts";

export function fetchModelServer(url: string, init: RequestInit): Promise<Response> {
  const parsed = new URL(url);
  const staysOnThisMachine = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  return fetch(url, staysOnThisMachine ? { ...init, proxy: false } : init);
}
