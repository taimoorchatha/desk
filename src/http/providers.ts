// The routes behind Settings' "Model providers": what can be added, the lists
// refreshed, and which local servers are running (docs/spec/providers.md,
// decision 11). Adding or removing an endpoint is a save of settings.json
// through /api/settings; keys go through /api/credentials. createCredentialRoutes
// returns these beside its own, because it is the one route factory serve.ts
// gives the connection. No key appears in a response: only hasKey.
import type { Connection } from "../llm/connection.ts";
import { PROFILES } from "../llm/openai/profiles.ts";
import type { Guard } from "./guard.ts";
import { withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

// A preset is marked untested until its own golden path passes against a real
// server of that kind (providers.md, decision 2).
const TESTED_KINDS = new Set<string>();

export function createProviderRoutes(deps: { guard: Guard; connection: Connection }) {
  const { guard, connection } = deps;

  function getProviders(): Response {
    // Left out until the sign-in row exists: the generic row would offer an address and key field for it.
    const addable = Object.entries(PROFILES).filter(([, profile]) => profile.key !== "signin");
    const presets = addable.map(([kind, profile]) => ({ kind, name: profile.name, address: profile.address ?? null, key: profile.key, untested: !TESTED_KINDS.has(kind) }));
    return Response.json({ presets, endpoints: connection.status().endpoints });
  }

  // The owner's Refresh: the lists are read again from every server.
  async function postRefresh(): Promise<Response> {
    connection.refreshModels();
    return Response.json(await connection.llm.listModels());
  }

  // Only when Settings or the connect screen asks, never on start-up.
  async function postLocal(): Promise<Response> {
    return Response.json({ found: await connection.findLocalServers() });
  }

  function guarded(handler: () => Response | Promise<Response>) {
    return async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await handler()));
  }

  return {
    "/api/providers": { GET: guarded(getProviders) },
    "/api/providers/refresh": { POST: guarded(postRefresh) },
    "/api/providers/local": { POST: guarded(postLocal) },
  };
}
