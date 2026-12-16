// The sidebar's New thread button, which opens a form for the folder the new
// thread works in.
import { useState, type FormEvent } from "react";
import { postJson } from "../../api.ts";
import { lastChoice, useModels } from "../../models.ts";

export function NewThread({ defaultWorkspace }: { defaultWorkspace: string }) {
  const models = useModels();
  const [error, setError] = useState<string | null>(null);
  // The folder the new thread will work in; null while the form is closed.
  const [workspace, setWorkspace] = useState<string | null>(null);

  async function newThread(e: FormEvent) {
    e.preventDefault();
    // The last model is sent only while the model list holds it, and its effort
    // only if that model takes it; anything else, including an empty field or
    // a list not loaded yet, is left to the server's default.
    const { model, effort } = lastChoice();
    const listed = models.find((each) => each.id === model);
    const takesEffort = effort !== undefined && listed?.efforts.includes(effort);
    const body = {
      workspace: workspace?.trim() || undefined,
      model: listed ? model : undefined,
      effort: takesEffort ? effort : undefined,
    };
    try {
      const { id } = await postJson("/api/threads", body);
      setError(null);
      setWorkspace(null);
      location.hash = `#t-${id}`;
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <>
      {workspace === null ? (
        <button onClick={() => setWorkspace(defaultWorkspace)}>New thread</button>
      ) : (
        <form className="new-thread" onSubmit={newThread}>
          <label>
            Workspace folder
            <input value={workspace} onChange={(e) => setWorkspace(e.target.value)} autoFocus />
          </label>
          <button type="submit">Start</button>
          <button type="button" onClick={() => setWorkspace(null)}>Cancel</button>
        </form>
      )}
      {error && <p className="error">{error}</p>}
    </>
  );
}
