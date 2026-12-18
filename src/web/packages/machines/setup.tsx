// One setup (an add, update or remove): every step first, then the current
// step as a card that waits for the owner. Everything a box sends renders as
// text, never HTML.
import { useEffect, useState } from "react";
import { CopyButton } from "../../markdown.tsx";
import { AskDesk } from "./ask.tsx";
import { HostKey, SignIn } from "./keys.tsx";
import { call } from "./request.ts";

export type Fingerprint = { type: string; sha256: string; yours: string };
export type Step = {
  id: string;
  title: string;
  why: string;
  kind: "run" | "trust" | "you-run" | "open";
  commands: string[];
  state: string;
  exitCode?: number;
  fingerprint?: Fingerprint;
  previous?: { sha256: string; trustedAt: string };
  url?: string;
};
export type SetupView = { kind: string; auto: boolean; current: string | null; done: boolean; steps: Step[]; output: string[] | string };
type Answer = (answer: string, fingerprint?: string) => void;

// What every ssh desk runs adds to the commands shown (cloud.md, "No man in the middle").
const SSH_OPTIONS = [
  "BatchMode=yes", "StrictHostKeyChecking=yes", "UserKnownHostsFile=~/.desk/machines/known_hosts", "GlobalKnownHostsFile=/dev/null",
  "HostKeyAlias=desk-<machine id>", "UpdateHostKeys=no", "VerifyHostKeyDNS=no", "CheckHostIP=no", "ControlMaster=no", "ControlPath=none",
  "ForwardAgent=no", "ForwardX11=no", "ForwardX11Trusted=no", "Tunnel=no", "PermitLocalCommand=no", "ClearAllForwardings=yes (not on the tunnel)",
].map((option) => `-o ${option}`).join("\n") + "\n-- before the destination";

// The machine is named at the top, so the owner knows which box to check a key on.
type Named = { name: string; dest: string };

export function Setup({ id, machine, onClose }: { id: string; machine?: Named; onClose: () => void }) {
  const [view, setView] = useState<SetupView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/machines/${encodeURIComponent(id)}`;

  async function show(request: Promise<SetupView>) {
    try {
      setView(await request);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }
  useEffect(() => {
    void show(call(`${base}/setup`));
  }, [id]);
  // While a setup runs, each view it shows asks for the next one 500 ms later.
  // A done setup, an error or an unmount ends the chain, and so does a host key
  // shown to the owner: nothing runs until they answer, and a poll must never
  // swap the key they are checking (cloud.md, "No man in the middle" 4).
  useEffect(() => {
    if (!view || view.done) return;
    const shown = view.steps.find((step) => step.id === view.current);
    const isKeyShown = shown?.kind === "trust" && shown.fingerprint !== undefined;
    if (isKeyShown) return;
    const timer = setTimeout(() => void show(call(`${base}/setup`)), 500);
    return () => clearTimeout(timer);
  }, [view]);

  const current = view?.steps.find((step) => step.id === view.current);
  const answer: Answer = (answer, fingerprint) => void show(call(`${base}/answer`, { step: view?.current, answer, fingerprint }));
  const output = Array.isArray(view?.output) ? view.output.join("\n") : view?.output;
  return (
    <div className="machine-setup">
      <button onClick={onClose}>Close</button>
      {machine && (
        <p>
          On <strong>{machine.name}</strong> <code>{machine.dest}</code>
        </p>
      )}
      {view?.auto && <span className="badge danger">Running the remaining steps without asking</span>}
      <ol>
        {view?.steps.map((step) => (
          <li key={step.id} className={step.id === view.current ? "current" : undefined}>
            {step.title} <span className="notice">{step.state}</span>
          </li>
        ))}
      </ol>
      {view?.done && <p>Done.</p>}
      {current && !view?.done && <StepCard step={current} auto={view!.auto} answer={answer} output={output ?? ""} />}
      {output && <p className="notice">Lines that start with | are what the box printed. Anything else is desk's.</p>}
      {output && <pre className="machine-output">{output}</pre>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function StepCard({ step, auto, answer, output }: { step: Step; auto: boolean; answer: Answer; output: string }) {
  const button = (label: string, value: string) => <button onClick={() => answer(value)}>{label}</button>;
  return (
    <div className="machine-step">
      <h3>{step.title}</h3>
      <p>{step.why}</p>
      {step.commands.map((command, i) => (
        <div key={i}>
          <pre>{command}</pre>
          {step.kind === "you-run" && <CopyButton text={command} />}
        </div>
      ))}
      <details>
        <summary>desk's ssh options</summary>
        <pre>{SSH_OPTIONS}</pre>
      </details>
      {step.exitCode !== undefined && <p className="notice">Exited with {step.exitCode}.</p>}
      {step.state === "failed" && <AskDesk step={step} output={output} />}
      {step.kind === "trust" && <HostKey step={step} trust={(sha256) => answer("trust", sha256)} />}
      {step.kind === "open" && <SignIn url={step.url} />}
      <div className="machine-buttons">
        {step.kind === "run" && button("Run", "run")}
        {step.kind === "you-run" && button("I ran it", "ran")}
        {step.kind === "run" && button("Skip", "skip")}
        {step.kind !== "open" && button("Stop", "stop")}
      </div>
      {step.kind === "run" && (
        <label>
          <input type="checkbox" checked={auto} disabled={auto} onChange={() => answer("auto")} /> Run the remaining steps without asking
        </label>
      )}
    </div>
  );
}
