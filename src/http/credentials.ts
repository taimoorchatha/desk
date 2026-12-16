// The connect screen's routes. A key travels one way: in through the POST, to
// the model and credentials.json. No response, log line or event carries it.
import { z } from "zod";
import type { Connection } from "../llm/connection.ts";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

const keyBody = z.object({
  provider: z.literal("anthropic"),
  apiKey: z.string().trim().min(1).max(1000).regex(/^\S+$/, "the key can't contain spaces"),
});

export function createCredentialRoutes(deps: { guard: Guard; connection: Connection }) {
  const { guard, connection } = deps;

  async function postKey(req: Request): Promise<Response> {
    const body = await readBody(req, keyBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    const refused = await connection.useKey(body.apiKey);
    if (refused) return Response.json({ error: refused }, { status: 400 });
    return Response.json(connection.status());
  }

  // "Check again", after `ant auth login` in a terminal. The reason names
  // each source that was refused, such as a stale ANTHROPIC_API_KEY.
  async function postCheck(): Promise<Response> {
    const reason = await connection.connect();
    return Response.json({ ...connection.status(), reason });
  }

  async function deleteKey(): Promise<Response> {
    const reason = await connection.forgetKey();
    return Response.json({ ...connection.status(), reason });
  }

  return {
    "/api/credentials": {
      POST: async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await postKey(req))),
      DELETE: async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await deleteKey())),
    },
    "/api/credentials/check": { POST: async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await postCheck())) },
  };
}
