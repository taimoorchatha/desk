// A fake MCP server's sign-in: its Protected Resource Metadata and its
// authorization server, on one origin as Notion's are (docs/spec/connectors.md,
// "Testing without Notion"). Tests reach it through `net`, so connectorFetch
// checks every URL it names, as it would a real server's.
import type { NetOptions } from "../../src/connectors/net.ts";

type Fields = Record<string, unknown>;
type Route = (fields: Fields, url: URL) => Response | Promise<Response>;
export type LogEntry = { method: string; path: string; query: Record<string, string>; fields: Fields };

export const FAKE_ORIGIN = "https://mcp.fake.example";
export const FAKE_ADDRESS = "93.184.216.34";

export function createFakeOAuth(origin = FAKE_ORIGIN) {
  const log: LogEntry[] = [];
  let registered = 0;
  // Tests change these documents, or replace a route, to play a broken server.
  const docs = {
    resource: { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["default"], bearer_methods_supported: ["header"] } as Fields,
    server: {
      issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`,
      revocation_endpoint: `${origin}/revoke`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    } as Fields,
  };
  const routes: Record<string, Route> = {
    "GET /.well-known/oauth-protected-resource/mcp": () => Response.json(docs.resource),
    "GET /.well-known/oauth-authorization-server": () => Response.json(docs.server),
    "POST /register": () => Response.json({ client_id: `fake-client-${++registered}`, client_id_issued_at: 0 }, { status: 201 }),
  };

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const text = req.method === "POST" ? await req.text() : "";
    const isJson = req.headers.get("content-type")?.includes("json") ?? false;
    const fields: Fields = isJson ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), fields });
    const route = routes[`${req.method} ${url.pathname}`];
    return route ? route(fields, url) : new Response("not found", { status: 404 });
  }

  // Every name resolves to one public address; the request's Host says which URL it was.
  const net: NetOptions = {
    localAddress: false,
    deskPort: 4199,
    resolve: async () => [FAKE_ADDRESS],
    fetch: (url, init) => {
      const named = new URL(url);
      named.host = new Headers(init.headers).get("host")!;
      return handle(new Request(named, init));
    },
  };

  return { log, docs, routes, handle, net };
}
