// The machines routes (docs/spec/cloud.md, Increment 2, FD). Settings →
// Machines calls them behind the guard, as owner routes, and `desk remote`
// calls the same handler on link.sock. A machine action is the owner's: the
// model has no tool that reaches either door, and every step still waits for
// the owner's answer.
import { z } from "zod";
import type { Machines } from "../machines/index.ts";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

const addBody = z.object({ dest: z.string().max(300), name: z.string().max(100).optional() });
const answerBody = z.object({
  step: z.string().max(50),
  answer: z.enum(["run", "skip", "stop", "trust", "ran", "auto"]),
  fingerprint: z.string().max(200).optional(),
});
// A step can run for minutes (an upload), longer than a request may sit idle.
// A refusal or a quick step answers within this wait. After it the view says
// "running", and whoever asked reads the setup again.
const ANSWER_WAIT_MS = 2_000;

const refuse = (text: string, status: number) => new Response(text, { status });

// `path` is what follows /api/machines, or /machines on link.sock: "", or
// /<machine id>/<action>.
export function machinesHandler(machines: Machines, answerWaitMs = ANSWER_WAIT_MS) {
  async function add(req: Request): Promise<Response> {
    const body = await readBody(req, addBody);
    if (typeof body === "string") return refuse(body, 400);
    try {
      return Response.json({ id: await machines.add(body.dest, body.name) });
    } catch (error) {
      return refuse((error as Error).message, 400);
    }
  }

  async function answer(req: Request, id: string): Promise<Response> {
    const body = await readBody(req, answerBody);
    if (typeof body === "string") return refuse(body, 400);
    const answering = machines.answer(id, body.step, body.answer, body.fingerprint);
    const refused = await Promise.race([answering, Bun.sleep(answerWaitMs).then(() => null)]);
    if (refused) return refuse(refused, 409);
    return Response.json(machines.view(id));
  }

  return async function handle(req: Request, path: string): Promise<Response> {
    const isGet = req.method === "GET";
    if (!isGet && req.method !== "POST") return refuse("Method not allowed", 405);
    if (path === "") return isGet ? Response.json({ machines: machines.list() }) : add(req);

    const [, id = "", action = ""] = path.split("/");
    if (isGet && action === "setup") {
      const view = await machines.setupOf(id);
      return view ? Response.json(view) : refuse("no setup is open for that machine", 404);
    }
    if (isGet) return refuse("Not found", 404);
    if (action === "answer") return answer(req, id);
    if (action === "update" || action === "remove") {
      const refused = await machines.start(action, id);
      return refused ? refuse(refused, 409) : Response.json(machines.view(id) ?? {});
    }
    if (action === "open") {
      const url = await machines.open(id).catch((error: Error) => error);
      return typeof url === "string" ? Response.json({ url }) : refuse(url.message, 409);
    }
    return refuse("Not found", 404);
  };
}

export function createMachineRoutes(deps: { guard: Guard; machines: Machines }) {
  const handle = machinesHandler(deps.machines);
  async function guarded(req: Request, server: { upgrade?: unknown }): Promise<Response> {
    const path = new URL(req.url).pathname.slice("/api/machines".length);
    return withSecurityHeaders(deps.guard.check(req, server) ?? (await handle(req, path)));
  }
  return { "/api/machines": guarded, "/api/machines/:id/:action": guarded };
}

// How `desk remote` asks the running desk. A body makes it a POST. A refusal
// throws the server's one plain line.
export async function askMachines(socketPath: string, path: string, body?: unknown): Promise<any> {
  const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) };
  const res = await fetch(`http://desk/machines${path}`, { ...init, unix: socketPath }).catch(() => null);
  if (!res) {
    throw new Error("desk isn't running on this laptop. Start it with `desk`, or run `desk link --tunnel` on the box and follow what it prints.");
  }
  const text = await res.text();
  if (!res.ok) throw new Error(text);
  return JSON.parse(text);
}
