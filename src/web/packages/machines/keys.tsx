// The two cards where trust is decided: the box's host key, and the
// sign-in link to the box's desk (cloud.md, "No man in the middle" and
// "No leaked credentials").
import { isSignInUrl } from "./request.ts";
import type { Step } from "./setup.tsx";

const YOURS: Record<string, string> = {
  matches: "Matches the key your own ssh already trusts.",
  differs: "Differs from the key your own ssh trusts: stop unless you know why.",
};

// The Trust answer names the fingerprint shown here, so a page left open
// can't trust a key that appeared since.
export function HostKey({ step, trust }: { step: Step; trust: (sha256: string) => void }) {
  const key = step.fingerprint;
  if (!key) return <p className="notice">desk has no key from the box yet.</p>;
  const file = key.type.toLowerCase().replace(/^ssh-/, "").split("-")[0];
  const yours = YOURS[key.yours] ?? "Your own ssh hasn't seen this host.";
  return (
    <div className="machine-key">
      {step.previous && (
        <>
          <p className="error">
            The box answered with a different host key than the one you trusted on {step.previous.trustedAt}. If you rebuilt or
            reinstalled it, check its new key on the box. Otherwise someone may be in the middle.
          </p>
          <p>Was</p>
          <div className="fingerprint">{step.previous.sha256}</div>
          <p>Now</p>
        </>
      )}
      <div className="fingerprint">
        {key.type} {key.sha256}
      </div>
      <p className={key.yours === "differs" ? "error" : "notice"}>{yours}</p>
      <p>
        Check it on the box, through a way in you already trust (its console, or a session you know is direct):
        <code> ssh-keygen -lf /etc/ssh/ssh_host_{file}_key.pub</code>
      </p>
      <button onClick={() => trust(key.sha256)}>Trust this key</button>
    </div>
  );
}

// Only a link desk built from the box's code: nothing else is ever opened.
export function SignIn({ url }: { url?: string }) {
  if (!isSignInUrl(url)) return <p className="notice">desk has no sign-in link for the box yet.</p>;
  return (
    <div>
      <a href={url} target="_blank" rel="noopener noreferrer">
        Open the box's desk in a new tab
      </a>
      <p className="notice">
        Until desk's per-origin sign-in lands, your browser also sends this laptop's desk cookie to the box. The box can't use it
        on its own, but only open boxes you trust. A box's page can also fill your browser with cookies until this desk stops
        loading; if it does, clear 127.0.0.1's cookies and sign in again with desk link.
      </p>
    </div>
  );
}
