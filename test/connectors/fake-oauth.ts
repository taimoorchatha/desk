// A fake MCP server's sign-in: its Protected Resource Metadata and its
// authorization server, on one origin as Notion's are (docs/spec/connectors.md,
// "Testing without Notion"). Tests reach it through `net`, so connectorFetch
// checks every URL it names, as it would a real server's.
// `bun test/connectors/fake-oauth.ts [port]` serves it on 127.0.0.1 for the
// golden paths, with an authorize page that has Allow and Deny.
import type { NetOptions } from "../../src/connectors/net.ts";
import { pkceChallenge } from "../../src/llm/chatgpt/oauth.ts";

type Fields = Record<string, unknown>;
type Route = (fields: Fields, url: URL) => Response | Promise<Response>;
type Form = Record<string, string>;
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
    "POST /token": (fields) => (fields.grant_type === "authorization_code" ? exchange(fields as Form) : refresh(fields as Form)),
    "POST /revoke": (fields) => (revoked.push(String(fields.token)), new Response(null, { status: 200 })),
    "GET /authorize": (_fields, url) => page(`<a href="/decide?choice=allow&${url.searchParams}">Allow</a> <a href="/decide?choice=deny&${url.searchParams}">Deny</a>`),
    "GET /decide": (_fields, url) => Response.redirect(approve(url.toString().replace("/decide", "/authorize"), url.searchParams.get("choice") as "allow" | "deny"), 303),
  };
  const control = { accessSeconds: 3600, rotate: true, grantRevoked: false };
  const codes = new Map<string, Form>();
  const refreshes = new Map<string, { used: boolean }>();
  const revoked: string[] = [];
  const fail = (error: string, status = 400) => Response.json({ error, error_description: `fake says ${error} with fake-refresh-1` }, { status });
  const page = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });

  // Where the server would send the owner's browser back after they chose.
  function approve(authorizeUrl: string, choice: "allow" | "deny"): string {
    const asked = Object.fromEntries(new URL(authorizeUrl).searchParams);
    const back = new URL(asked.redirect_uri!);
    back.searchParams.set("state", asked.state!);
    back.searchParams.set("iss", origin);
    if (choice === "deny") return back.searchParams.set("error", "access_denied"), back.toString();
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, asked);
    back.searchParams.set("code", code);
    return back.toString();
  }

  function issue(withRefresh: boolean): Response {
    const number = refreshes.size + 1;
    if (withRefresh) refreshes.set(`fake-refresh-${number}`, { used: false });
    const refreshToken = withRefresh ? { refresh_token: `fake-refresh-${number}` } : {};
    return Response.json({ access_token: `fake-access-${number}`, ...refreshToken, token_type: "bearer", expires_in: control.accessSeconds, scope: "default", workspace_name: "Fake Workspace" });
  }

  async function exchange(form: Form): Promise<Response> {
    const asked = codes.get(form.code ?? "");
    codes.delete(form.code ?? "");
    if (!asked) return fail("invalid_grant");
    const isPkceGood = (await pkceChallenge(form.code_verifier ?? "")) === asked.code_challenge;
    const isSameAsAsked = form.redirect_uri === asked.redirect_uri && form.client_id === asked.client_id && form.resource === asked.resource;
    return isPkceGood && isSameAsAsked ? issue(true) : fail("invalid_grant");
  }

  // Rotates on each use; a used refresh token coming back revokes the whole grant, as Notion does.
  function refresh(form: Form): Response {
    const known = refreshes.get(form.refresh_token ?? "");
    if (!known || control.grantRevoked) return fail("invalid_grant");
    if (known.used) return (control.grantRevoked = true), fail("invalid_grant");
    if (form.resource !== `${origin}/mcp`) return fail("invalid_target");
    known.used = control.rotate;
    return issue(control.rotate);
  }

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

  return { log, docs, routes, handle, net, approve, control, revoked };
}

if (import.meta.main) {
  let fake: ReturnType<typeof createFakeOAuth> | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.argv[2] ?? 0), fetch: (req) => fake!.handle(req) });
  fake = createFakeOAuth(`http://127.0.0.1:${server.port}`);
  console.log(`fake connector sign-in at http://127.0.0.1:${server.port}/mcp`);
}
