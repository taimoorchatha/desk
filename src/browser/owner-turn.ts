// The owner's turn at a chat's browser in the session manager (GitHub issue
// #109): what an agent's call waits on, and the note it gets at hand back.
import { z } from "zod";
import { cleanUrl } from "./page-text.ts";

// The owner has the chat's browser: the agent's calls wait for ended.
export interface OwnerTurn {
  ended: Promise<void>;
  end: () => void;
  onHeld: () => void;
  handingBack?: Promise<string | undefined>;
}

// True when Stop came first.
export function waitForTurn(turn: OwnerTurn, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => resolve(true);
    signal?.addEventListener("abort", onAbort, { once: true });
    void turn.ended.then(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    });
  });
}

// Where the owner left the agent, without the query or fragment, which hold
// what a sign-in sends back and what the owner searched for.
export const handBackNote = (url: string | undefined) => (url ? `The owner used the browser: now on ${cleanUrl(url.split(/[?#]/, 1)[0]!)}` : "The owner used the browser.");
export const tabUrl = z.object({ tab: z.object({ url: z.string().max(5_000) }).nullable() });
