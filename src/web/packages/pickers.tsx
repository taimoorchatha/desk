// Model and effort pickers beside each composer's send hint. A change applies
// from the thread's next reply and becomes the start for new threads. Also the
// timeline's note when a thread moves to another model.
import { useState } from "react";
import { threadSettings } from "../../loop/request.ts";
import type { EventData } from "../../types.ts";
import { EFFORTS, rememberChoice, useModels, type Choice } from "../models.ts";
import { definePackage, type ComposerActionProps, type MessageRendererProps } from "../slots.tsx";

function Pickers({ thread, running, events }: ComposerActionProps) {
  const models = useModels();
  const [error, setError] = useState<string | null>(null);
  // Before the replay reaches it, the thread has no settings to show.
  if (!events.some((event) => event.type === "thread.created")) return null;
  const now = threadSettings(events);
  // A model the list doesn't know, such as one that went away, still shows,
  // with every level: the API says if it refuses one.
  const listed = models.find((model) => model.id === now.model);
  const modelOptions = listed ? models : [{ id: now.model, name: now.model }, ...models];
  const levelsOf = (id: string) => models.find((model) => model.id === id)?.efforts ?? EFFORTS;
  const levels = levelsOf(now.model);
  const effortOptions = levels.includes(now.effort) ? levels : [now.effort, ...levels];

  async function change(choice: Choice) {
    // The whole pair this pane shows, so a new thread never gets this effort
    // with a model picked earlier on another thread.
    rememberChoice({ model: now.model, effort: now.effort, ...choice });
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(choice) };
    try {
      const res = await fetch(`/api/threads/${thread}/settings`, init);
      setError(res.ok ? null : await res.text());
    } catch (err) {
      setError(String(err));
    }
  }

  // On a model that doesn't take the current effort, start at high, which
  // every model with effort takes.
  function changeModel(model: string) {
    const keepsEffort = levelsOf(model).includes(now.effort);
    void change(keepsEffort ? { model } : { model, effort: "high" });
  }

  return (
    <span className="pickers">
      <select aria-label="Model" value={now.model} disabled={running} onChange={(e) => changeModel(e.target.value)}>
        {modelOptions.map((model) => (
          <option key={model.id} value={model.id}>{model.name}</option>
        ))}
      </select>
      <select aria-label="Effort" value={now.effort} disabled={running} onChange={(e) => void change({ effort: e.target.value as Choice["effort"] })}>
        {effortOptions.map((level) => (
          <option key={level} value={level}>{level}</option>
        ))}
      </select>
      {error && <span className="error">{error}</span>}
    </span>
  );
}

function ModelChanged({ event }: MessageRendererProps) {
  const { model } = event.data as EventData["thread.model_changed"];
  const name = useModels().find((each) => each.id === model)?.name ?? model;
  return <div className="msg notice">Switched to {name}. This reply re-reads the whole thread without the cache.</div>;
}

export const pickers = definePackage({
  id: "pickers",
  slots: {
    "composer.action": { render: Pickers },
    "message.renderer": { type: "thread.model_changed", render: ModelChanged },
  },
});
