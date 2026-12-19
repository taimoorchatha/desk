// What "New chat under this one" starts from: the parent's folder, model,
// provider and effort as they are now, so the owner changes only what differs.
import type { EventData, ThreadSummary } from "../../../types.ts";
import { modelValue } from "../../models.ts";
import { threadLabel, type Store } from "../../store.ts";

export type UnderChoices = { id: string; title: string; folder: string; model: string; effort: string };

export function underChoices(store: Store, parent: ThreadSummary): UnderChoices {
  const view = store.viewOf(parent.id);
  const created = view.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  let model = created?.model ?? parent.model;
  let effort: string = created?.effort ?? "";
  for (const event of view) {
    if (event.type === "thread.model_changed") model = (event.data as EventData["thread.model_changed"]).model;
    if (event.type === "thread.effort_changed") effort = (event.data as EventData["thread.effort_changed"]).effort;
  }
  const title = threadLabel(store.get(), parent.id) ?? parent.title;
  return { id: parent.id, title, folder: parent.workspace ?? "", model: modelValue({ id: model, provider: created?.provider }), effort };
}
