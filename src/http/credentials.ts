// The connect screen's and Settings' key routes. A key travels one way: in
// through the POST, to the model server and credentials.json. No response, log
// line or event carries it. The provider is "anthropic" or an endpoint's id.
import { z } from "zod";
import type { Connection } from "../llm/connection.ts";
import { SIGN_IN_FIRST, usesSignIn } from "../llm/openai/profiles.ts";
import { createAgentRoutes } from "./agents.ts";
import { createChatGptRoutes } from "./chatgpt.ts";
import type { Guard } from "./guard.ts";
import { createProviderRoutes } from "./providers.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

const providerId = z.string().min(1).max(50);
const checkBody = z.object({ provider: providerId.optional() });
const keyBody = z.object({
  provider: providerId,
  apiKey: z.string().trim().min(1).max(1000).regex(/^\S+$/, "the key can't contain spaces"),
});

export function createCredentialRoutes(deps: { guard: Guard; connection: Connection }) {
  const { guard, connection } = deps;

  async function postKey(req: Request): Promise<Response> {
    const body = await readBody(req, keyBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    const isAnthropic = body.provider === "anthropic";
    const refused = isAnthropic ? await connection.useKey(body.apiKey) : await connection.useEndpointKey(body.provider, body.apiKey);
    if (refused) return Response.json({ error: refused }, { status: 400 });
    return Response.json(connection.status());
  }

  // "Check again", after `ant auth login` in a terminal. The reason names
  // each source that was refused, such as a stale ANTHROPIC_API_KEY. For an
  // endpoint it is the server's answer, or "ok".
  async function postCheck(req: Request): Promise<Response> {
    const body = await readBody(req, checkBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    const isEndpoint = body.provider !== undefined && body.provider !== "anthropic";
    const reason = isEndpoint ? await connection.checkEndpoint(body.provider!) : await connection.connect();
    return Response.json({ ...connection.status(), reason });
  }

  // Forgets one provider's key; the others stay. No provider means Anthropic's.
  async function deleteKey(req: Request): Promise<Response> {
    const provider = new URL(req.url).searchParams.get("provider") ?? "anthropic";
    if (provider === "anthropic") {
      const reason = await connection.forgetKey();
      return Response.json({ ...connection.status(), reason });
    }
    const endpoint = connection.endpoint(provider);
    if (!endpoint) return new Response("There is no provider with that id.", { status: 400 });
    // Its address is OpenAI's, so this would delete the OpenAI endpoint's key.
    if (usesSignIn(endpoint)) return new Response(SIGN_IN_FIRST, { status: 400 });
    await connection.forgetEndpointKey(endpoint.baseUrl);
    return Response.json({ ...connection.status(), reason: "forgotten" });
  }

  return {
    ...createProviderRoutes(deps),
    ...createAgentRoutes(deps),
    ...createChatGptRoutes(deps),
    "/api/credentials": {
      POST: async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await postKey(req))),
      DELETE: async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await deleteKey(req))),
    },
    "/api/credentials/check": { POST: async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await postCheck(req))) },
  };
}
