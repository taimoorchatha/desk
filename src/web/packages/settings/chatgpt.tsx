// The ChatGPT row in Settings, "Model providers" (docs/spec/chatgpt.md, decision 8).
// ChatGPT has no address and no key: the page asks desk to start a sign-in,
// goes where desk says, and reads the outcome from /api/status as plain text.
// No token ever reaches this page.
import { useEffect, useState } from "react";
import type { ChatGptStatus } from "../../../llm/chatgpt/session.ts";
import { deskFetch, postJson } from "../../api.ts";
import "./chatgpt.css";

type Run = (work: () => Promise<unknown>) => Promise<void>;

const USAGE_URL = "https://chatgpt.com/settings/usage";
const WELCOMED_KEY = "desk.chatgptWelcomed";
const DID_NOT_ALLOW_PLAN_USE = "ChatGPT didn't allow plan use for desk.";
// testServer is true when desk's sign-in is the dev fake's, not OpenAI's.
type Status = ChatGptStatus & { testServer?: boolean };
const SIGNED_OUT: Status = { signedIn: false, email: null, planUse: false, error: null };

// Tests run without a browser, where there is no localStorage.
const wasWelcomed = () => typeof localStorage !== "undefined" && localStorage.getItem(WELCOMED_KEY) === "1";

// An https page, or the dev fake, which is http and always on this machine.
function isSignInAddress(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" || (protocol === "http:" && hostname === "127.0.0.1");
}

async function readJson(path: string): Promise<any> {
  const res = await deskFetch(path).catch(() => null);
  return res?.ok ? await res.json().catch(() => null) : null;
}

type Props = { modelCount: number; busy: boolean; canEditList: boolean; run: Run; remove: () => void };

export function ChatGptRow({ modelCount, busy, canEditList, run, remove }: Props) {
  const [status, setStatus] = useState<Status>(SIGNED_OUT);
  const [welcomed, setWelcomed] = useState(wasWelcomed);

  async function readStatus() {
    const answer = await readJson("/api/status");
    setStatus(answer?.chatgpt ?? SIGNED_OUT);
  }
  // On the first show and after every action the section runs, so the row never shows an old state.
  useEffect(() => {
    if (!busy) void readStatus();
  }, [busy]);

  async function continueWithChatGpt() {
    const { url } = await postJson("/api/chatgpt/signin", {});
    // The answer is checked, not trusted: an https page, or the dev fake on this machine (http, loopback only).
    if (typeof url !== "string" || !isSignInAddress(url)) throw new Error("desk gave no address to sign in at.");
    location.assign(url);
  }

  async function signOut() {
    await postJson("/api/chatgpt/signout", {});
  }

  function dismissWelcome() {
    localStorage.setItem(WELCOMED_KEY, "1");
    setWelcomed(true);
  }

  const isUsable = status.signedIn && status.planUse;
  const problem = status.error ?? (status.signedIn && !status.planUse ? DID_NOT_ALLOW_PLAN_USE : null);
  const modelsText = `${modelCount} ${modelCount === 1 ? "model" : "models"}`;
  return (
    <li className="provider provider-chatgpt">
      <strong>ChatGPT</strong>
      {status.testServer && <span className="notice"> · Test server</span>}
      {isUsable ? (
        <span> · {status.email ?? "Signed in"} · Using ChatGPT plan · {modelsText}</span>
      ) : (
        <span className="notice"> · Uses your ChatGPT plan instead of a key. Every reply in a ChatGPT chat uses it, including the steps desk takes on its own.</span>
      )}
      {problem && <div className="error" role="status">{problem}</div>}
      {isUsable && !welcomed && (
        <div className="notice">Chats on ChatGPT use your ChatGPT plan, not an API key. <button onClick={dismissWelcome}>Got it</button></div>
      )}
      <div>
        {isUsable && <a href={USAGE_URL} target="_blank" rel="noopener noreferrer">Manage usage ↗</a>}
        {status.signedIn && <button disabled={busy} onClick={() => void run(signOut)}>Sign out</button>}
        {!isUsable && <button disabled={busy} onClick={() => void run(continueWithChatGpt)}>Continue with ChatGPT</button>}
        <button disabled={busy || !canEditList} onClick={remove}>Remove</button>
      </div>
    </li>
  );
}
