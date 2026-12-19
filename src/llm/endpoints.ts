// The endpoints the owner has set up (settings.json, "endpoints") and the rules
// for their addresses. Every address is normalized the same way when it is
// saved, read back from a hand-edited file, or asked for a key, so the
// address a key is saved under is the address a request goes to.
import { z } from "zod";
import { agentName } from "../agents/names.ts";

export const ENDPOINT_KINDS = ["openai", "ollama", "lmstudio", "vllm", "llamacpp", "openrouter", "groq", "together", "other", "chatgpt"] as const;
export type EndpointKind = (typeof ENDPOINT_KINDS)[number];
export type Endpoint = { id: string; name: string; kind: EndpointKind; baseUrl: string };

// The ChatGPT sign-in's token goes only to this address (docs/spec/chatgpt.md, decision 1).
export const CHATGPT_ADDRESS = "https://api.openai.com/v1";

export const KEY_REFUSAL = "A key goes only over https or to this machine.";
export const UNENCRYPTED_WARNING = "This address is on another machine over plain http, so prompts and code cross the network unencrypted.";

type Checked = { address: string } | { error: string };

// "This machine" means a literal loopback address, 127.0.0.0/8 or [::1]. The URL
// parser has already turned shorthand such as 127.1 into dotted form.
export function isLoopbackHost(hostname: string): boolean {
  return hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

// Errors never quote the input: it may hold a password.
export function normalizeAddress(input: string): Checked {
  const hasForbiddenCharacter = /[?#\\\s]/.test(input);
  if (hasForbiddenCharacter || input.length > 2000) return { error: "That isn't a plain web address: no spaces, backslashes, query or fragment." };
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { error: "That isn't a web address." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { error: "The address must start with http:// or https://." };
  if (url.username !== "" || url.password !== "") return { error: "The address can't hold a user name or password." };
  // Bun's fetch tries ::1 before 127.0.0.1 for localhost, and another user on
  // this computer can listen there; the name is never sent anywhere.
  if (url.hostname === "localhost" || url.hostname === "localhost.") url.hostname = "127.0.0.1";
  return { address: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}` };
}

// Asked again before every request, with the address as stored, so a hand edit
// or a restored settings version can't send a key where it may not go.
export function keyMayTravel(address: string): boolean {
  const checked = normalizeAddress(address);
  if ("error" in checked) return false;
  const url = new URL(checked.address);
  return url.protocol === "https:" || isLoopbackHost(url.hostname);
}

// Plain http to another machine is allowed with no key, with this warning.
export function unencryptedWarning(address: string): string | null {
  const checked = normalizeAddress(address);
  if ("error" in checked) return null;
  const url = new URL(checked.address);
  const isUnencrypted = url.protocol === "http:" && !isLoopbackHost(url.hostname);
  return isUnencrypted ? UNENCRYPTED_WARNING : null;
}

const baseUrl = z.string().transform((input, ctx) => {
  const checked = normalizeAddress(input);
  if ("error" in checked) {
    ctx.addIssue({ code: "custom", message: checked.error });
    return z.NEVER;
  }
  return checked.address;
});

// The id and kind are fixed once made, because chats are pinned to the id. Not
// a loose object: a stray apiKey field must not reach the versioned settings file.
export const endpointSchema = z
  .object({
    // "anthropic" is how the credentials routes name desk's own provider; an
    // endpoint with that id would get Anthropic's treatment, and its key.
    id: z
      .string()
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
      .max(50)
      .refine((id) => id !== "anthropic", "anthropic is desk's own provider")
      // A chat's provider names an endpoint or an agent program, never both (docs/spec/acp.md, decision 1).
      .refine((id) => agentName(id) === undefined, "that id is an agent's"),
    name: z.string().min(1).max(100),
    kind: z.enum(ENDPOINT_KINDS),
    baseUrl,
  })
  // So a hand edit or a restored settings version can't send the ChatGPT token elsewhere.
  .refine((endpoint) => endpoint.kind !== "chatgpt" || (endpoint.id === "chatgpt" && endpoint.baseUrl === CHATGPT_ADDRESS), "ChatGPT has one fixed id and address.");

export const endpointsSchema = z.array(endpointSchema).max(50).refine((list) => new Set(list.map((e) => e.id)).size === list.length, "Two endpoints share an id.");

export type Reachability = { reachable: boolean; error: string | null };

// A key must never reach the owner's screen, a log or the settings, even inside
// a server's own error text.
export function scrubKey(text: string, apiKey: string | undefined): string {
  return apiKey ? text.split(apiKey).join("[key]") : text;
}

// The server's own words, such as OpenAI's "Incorrect API key provided".
async function serverReason(res: Response, apiKey: string | undefined): Promise<string> {
  try {
    const body = JSON.parse((await res.text()).slice(0, 5000)) as { error?: { message?: unknown } | string };
    const message = typeof body.error === "string" ? body.error : body.error?.message;
    // Scrub before cutting: a cut can leave half a key that no longer matches.
    return typeof message === "string" ? scrubKey(message, apiKey).slice(0, 200) : "";
  } catch {
    return "";
  }
}

// One GET of /models, which every server that speaks this API has. The key goes
// only where keyMayTravel allows, and never follows a redirect to another host.
export async function probeEndpoint(endpoint: Endpoint, apiKey: string | undefined, fetchIt: (url: string, init: RequestInit) => Promise<Response>, timeoutMs: number): Promise<Reachability> {
  const sendsKey = apiKey !== undefined && keyMayTravel(endpoint.baseUrl);
  const headers: Record<string, string> = sendsKey ? { authorization: `Bearer ${apiKey}` } : {};
  let res: Response;
  try {
    res = await fetchIt(`${endpoint.baseUrl}/models`, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { reachable: false, error: `Can't reach ${endpoint.name} at ${new URL(endpoint.baseUrl).host}. Is it running?` };
  }
  if (res.ok) return { reachable: true, error: null };
  const reason = await serverReason(res, apiKey);
  const isRefusal = res.status === 401 || res.status === 403;
  if (isRefusal && !sendsKey) return { reachable: true, error: `${endpoint.name} wants a key for this address.` };
  if (isRefusal) return { reachable: true, error: `The key for ${endpoint.name} was refused${reason ? `: ${reason}` : "."}` };
  return { reachable: true, error: `${endpoint.name} answered ${res.status}${reason ? `: ${reason}` : "."}` };
}
