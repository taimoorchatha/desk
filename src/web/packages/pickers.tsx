// Model and effort pickers beside each composer's send hint. A change applies
// from the thread's next reply, to this thread; the server also keeps a picked
// model for new chats while Settings' switch is on. Also the timeline's note
// when a thread moves to another model.
import { useState } from "react";
import { agentName } from "../../agents/names.ts";
import { agentChoice, agentPicks, latestAgentOptions } from "../../agents/options.ts";
import { threadProvider, threadSettings } from "../../loop/request.ts";
import type { Effort, EventData } from "../../types.ts";
import { deskFetch } from "../api.ts";
import { ModelPicker } from "../model-picker.tsx";
import { EFFORTS, modelValue, useModels } from "../models.ts";
import { definePackage, type ComposerActionProps, type MessageRendererProps } from "../slots.tsx";

function Pickers({ thread, running, events }: ComposerActionProps) {
  const models = useModels();
  const [error, setError] = useState<string | null>(null);
  // Before the replay reaches it, the thread has no settings to show.
  if (!events.some((event) => event.type === "thread.created")) return null;
  const now = threadSettings(events);
  const pinned = threadProvider(events);
  const nowValue = modelValue({ id: now.model, provider: pinned });
  // A model the list doesn't know, such as one that went away, still shows,
  // with every level: the API says if it refuses one.
  const listed = models.find((model) => modelValue(model) === nowValue);
  // An agent that isn't listed takes no effort either.
  const unlisted = { id: now.model, name: now.model, contextWindow: 0, efforts: agentName(pinned) ? [] : EFFORTS, provider: pinned };
  const modelOptions = listed ? models : [unlisted, ...models];
  const levelsOf = (value: string) => models.find((model) => modelValue(model) === value)?.efforts ?? EFFORTS;
  const levels = (listed ?? unlisted).efforts;
  const effortOptions = levels.includes(now.effort) ? levels : [now.effort, ...levels];
  // A chat on an agent: the agent's own choices, known once it has opened a session.
  const agentOptions = agentName(pinned) ? latestAgentOptions(events, pinned) : [];
  const picks = agentPicks(events);

  async function change(choice: { model?: string; effort?: Effort; agentOption?: { configId: string; value: string } }) {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(choice) };
    try {
      const res = await deskFetch(`/api/threads/${thread}/settings`, init);
      setError(res.ok ? null : await res.text());
    } catch (err) {
      setError(String(err));
    }
  }

  // On a model that doesn't take the current effort, start at high, which
  // every model with effort takes.
  function changeModel(value: string) {
    const model = models.find((each) => modelValue(each) === value)?.id ?? value;
    const newLevels = levelsOf(value);
    const keepsEffort = newLevels.includes(now.effort) || newLevels.length === 0;
    void change(keepsEffort ? { model } : { model, effort: "high" });
  }

  return (
    <span className="pickers">
      <ModelPicker label="Model" models={modelOptions} value={nowValue} pinned={pinned} disabled={running} onChange={changeModel} />
      {levels.length > 0 && (
        <select aria-label="Effort" value={now.effort} disabled={running} onChange={(e) => void change({ effort: e.target.value as Effort })}>
          {effortOptions.map((level) => (
            <option key={level} value={level}>{level}</option>
          ))}
        </select>
      )}
      {agentOptions.map((option) => (
        <select key={option.id} aria-label={option.name} value={agentChoice(option, picks)} disabled={running} onChange={(e) => void change({ agentOption: { configId: option.id, value: e.target.value } })}>
          {option.values.map((choice) => (
            <option key={choice.value} value={choice.value}>{choice.name}</option>
          ))}
        </select>
      ))}
      {listed?.note && <span className="notice">{listed.note}</span>}
      {error && <span className="error">{error}</span>}
    </span>
  );
}

function ModelChanged({ event }: MessageRendererProps) {
  const { model } = event.data as EventData["thread.model_changed"];
  const name = useModels().find((each) => each.id === model)?.name ?? model;
  return <div className="msg notice">Switched to {name}. This reply re-reads the whole thread without the cache.</div>;
}

function AgentOptionSet({ event, events }: MessageRendererProps) {
  const { configId, value } = event.data as EventData["agent.option_set"];
  const created = events.find((each) => each.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  const option = latestAgentOptions(events, created?.provider ?? "").find((each) => each.id === configId);
  const choice = option?.values.find((each) => each.value === value)?.name ?? value;
  return <div className="msg notice">{option?.name ?? configId}: {choice}, from the agent's next turn.</div>;
}

export const pickers = definePackage({
  id: "pickers",
  slots: {
    "composer.action": { render: Pickers },
    "message.renderer": [
      { type: "thread.model_changed", render: ModelChanged },
      { type: "agent.option_set", render: AgentOptionSet },
    ],
  },
});
