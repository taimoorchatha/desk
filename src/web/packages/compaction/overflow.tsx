// When a reply failed because the chat is over its model's window
// (docs/spec/compaction.md, decision 9): one more row under the error, in
// plain words, with Compact now when the kept part and a summary would fit.
import { useContext, useState } from "react";
import { estimateTokens, repliesUnderWithdrawnCompactions } from "../../../compaction/cut.ts";
import { threadOrder } from "../../../loop/order.ts";
import { threadProvider, threadSettings } from "../../../loop/request.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { modelValue, useModels } from "../../models.ts";
import type { MessageRendererProps } from "../../slots.tsx";
import { TabThreadContext } from "../../store.ts";
import { formatTokens } from "../yolo/info.ts";
import { planCompact, startCompact } from "./commands.ts";
import { openContinue } from "./continue.tsx";

// Anthropic's "prompt is too long" and model_context_window_exceeded, and a
// Responses server's context_length_exceeded.
const OVER_WINDOW = /prompt is too long|context_window_exceeded|context_length_exceeded/i;
const CHARS_PER_TOKEN = 3.5;

function isOwnersMessage(event: StoredEvent): boolean {
  return event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;
}

// Cheap checks first, with no hooks: this renders under every reply's end,
// and most never failed.
function OverflowRow(props: MessageRendererProps) {
  const data = props.event.data as EventData["execution.ended"];
  const isOverflow = data.outcome === "failed" && OVER_WINDOW.test(data.error ?? "");
  if (!isOverflow) return null;
  // An older failure's offer is stale once the chat has gone on.
  const isNewest = props.events.findLast((each) => each.type === "execution.ended")?.id === props.event.id;
  if (!isNewest) return null;
  return <OverflowNotice {...props} />;
}

function OverflowNotice({ event, events, store }: MessageRendererProps) {
  const tab = useContext(TabThreadContext) ?? event.thread;
  const models = useModels();
  const [error, setError] = useState<string | null>(null);

  const ordered = threadOrder(events);
  const current = modelValue({ id: threadSettings(ordered).model, provider: threadProvider(ordered) });
  const model = models.find((each) => modelValue(each) === current);
  if (!model || model.contextWindow <= 0) return null;
  const window = model.contextWindow;

  const message = ordered.findLast(isOwnersMessage);
  const messageTokens = Math.ceil(((message?.data as EventData["msg.user"] | undefined)?.text.length ?? 0) / CHARS_PER_TOKEN);
  if (messageTokens > window) {
    return (
      <div className="msg notice compaction-overflow">
        Your last message alone is ≈{formatTokens(messageTokens)} tokens, over {model.name}'s window. Edit it in a new branch, or continue in a new chat.{" "}
        <button onClick={() => openContinue(tab)}>Continue in a new chat with a summary</button>
      </div>
    );
  }

  async function compactNow() {
    setError(null);
    try {
      await startCompact(store, tab, { focus: "" });
    } catch (err) {
      setError(String(err));
    }
  }
  // As desk sizes it: replies written under an undone summary size nothing.
  const size = estimateTokens(ordered, repliesUnderWithdrawnCompactions(ordered));
  const plan = planCompact(ordered);
  // What stays after the whole cut; the summary's own size isn't known until it is written.
  const fits = !("refused" in plan) && size - plan.condenses < window;
  return (
    <div className="msg notice compaction-overflow">
      This chat is over {model.name}'s context window (≈{formatTokens(size)} of {formatTokens(window)} tokens).
      {fits && <> <button onClick={() => void compactNow()}>Compact now</button></>}{" "}
      <button onClick={() => openContinue(tab)}>Continue in a new chat with a summary</button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

export const overflowRenderer = { type: "execution.ended", render: OverflowRow };
