// One connector's tools in Settings (docs/spec/connectors.md, decisions 4 and
// 10): each tool's on/off switch, the server's own read-only mark, and its
// description and schema as plain text. A tool whose text changed since the
// owner last looked, or new since the server's first listing, is held out of
// new chats until its text is shown here and the owner accepts it.
import { useEffect, useState } from "react";
import type { ConnectorStatus, ToolState } from "../../../connectors/index.ts";
import type { LeftOut } from "../../../connectors/tools.ts";
import { deskFetch } from "../../api.ts";
import { Shown } from "../../hidden.tsx";

export type Detail = ConnectorStatus & { toolList: ToolState[]; leftOut: LeftOut[] };

// A refusal comes back as the server's plain words.
export async function sendConnector(path: string, body?: unknown, method = "POST"): Promise<any> {
  const init = { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) };
  const res = await deskFetch(path, init).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error((await res.text()) || "desk refused that without saying why.");
  return res.json();
}

const textOf = (text: { description: string; inputSchema: unknown }) => `${text.description}\n\n${JSON.stringify(text.inputSchema, null, 2)}`;

function Review({ tool, accept }: { tool: ToolState; accept: () => void }) {
  return (
    <div className="connector-review">
      {tool.accepted && (
        <>
          <p className="notice">You last accepted:</p>
          <pre><Shown text={textOf(tool.accepted)} /></pre>
        </>
      )}
      <p className="notice">Now:</p>
      <pre><Shown text={textOf(tool)} /></pre>
      <button type="button" onClick={accept}>Accept the new text</button>
    </div>
  );
}

function ToolRow({ tool, serverName, turn, accept }: { tool: ToolState; serverName: string; turn: (on: boolean) => void; accept: () => void }) {
  const [reviewing, setReviewing] = useState(false);
  return (
    <li className="connector-tool">
      <label>
        <input type="checkbox" checked={tool.on} onChange={(e) => turn(e.target.checked)} /> <code>{tool.mcpName}</code>
      </label>
      {tool.readOnly && <span className="notice"> · {serverName} says this tool only reads</span>}
      {tool.changed && (
        <>
          <span className="error"> · {tool.accepted ? "Changed since you last looked" : "New since you last looked"}</span>{" "}
          <button type="button" className="link" onClick={() => setReviewing(!reviewing)}>{reviewing ? "Hide" : "Review"}</button>
        </>
      )}
      {reviewing && <Review tool={tool} accept={accept} />}
      <details>
        <summary>Description</summary>
        <pre><Shown text={textOf(tool)} /></pre>
      </details>
    </li>
  );
}

// `readAgainWhen` changes after a row action such as Refresh tools, which can
// change the tools without this panel knowing; it keeps what it shows meanwhile.
export function ToolsPanel({ id, onChange, readAgainWhen }: { id: string; onChange: () => void; readAgainWhen: number }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      setDetail(await sendConnector(`/api/connectors/${id}`, undefined, "GET"));
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }
  useEffect(() => {
    void load();
  }, [id, readAgainWhen]);

  async function change(path: string, body: unknown) {
    setError(null);
    try {
      setDetail(await sendConnector(`/api/connectors/${id}/${path}`, body));
      onChange();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      await load();
    }
  }

  if (error && !detail) return <p className="error">{error}</p>;
  if (!detail) return null;
  return (
    <div className="connector-tools">
      {error && <p className="error">{error}</p>}
      {detail.toolList.length === 0 && <p className="notice">No tools listed. Use Refresh tools once it is connected.</p>}
      <ul>
        {detail.toolList.map((tool) => (
          <ToolRow
            key={tool.mcpName}
            tool={tool}
            serverName={detail.name}
            turn={(on) => void change("tools", { tools: { [tool.mcpName]: on } })}
            accept={() => void change("accept", { tools: { [tool.mcpName]: tool.textHash } })}
          />
        ))}
      </ul>
      {detail.leftOut.map((each) => (
        <p key={`${each.mcpName}-${each.reason}`} className="notice">Left out: {each.mcpName ? <code>{each.mcpName}</code> : "a tool"}, because {each.reason}.</p>
      ))}
    </div>
  );
}
