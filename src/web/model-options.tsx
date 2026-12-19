// The <option>s of a model select, shared by the pickers, the New thread panel
// and Settings: grouped by provider with each model's badges. A chat is pinned
// to one provider, so the others' models show greyed out and say why.
import type { ModelInfo } from "../types.ts";
import { groupByProvider, groupLabel, modelBadges, modelValue, providerName, useProviders } from "./models.ts";

function label(model: ModelInfo): string {
  const badges = modelBadges(model);
  return badges.length === 0 ? model.name : `${model.name} (${badges.join(", ")})`;
}

function options(models: ModelInfo[], isOther: boolean) {
  return models.map((model) => <option key={modelValue(model)} value={modelValue(model)} disabled={isOther}>{label(model)}</option>);
}

type Groups = ReturnType<typeof groupByProvider>;

function GroupedOptions({ groups, pinned }: { groups: Groups; pinned?: string }) {
  const providers = useProviders();
  return (
    <>
      {groups.map((group) => {
        const name = providerName(group.provider, providers);
        const isOther = pinned !== undefined && group.provider !== pinned;
        return (
          <optgroup key={group.provider} label={isOther ? `Start a new chat to use ${name}` : groupLabel(group.provider, name)}>
            {options(group.models, isOther)}
          </optgroup>
        );
      })}
    </>
  );
}

// With one provider and nothing pinned elsewhere there is nothing to group, so
// a Claude-only desk looks as it did and asks for no provider names.
export function ModelOptions({ models, pinned }: { models: ModelInfo[]; pinned?: string }) {
  const groups = groupByProvider(models, pinned);
  // A group of ChatGPT's models keeps its label even alone, since the label says the plan is used.
  const isOneGroup = groups.length === 1 && (pinned === undefined || groups[0]!.provider === pinned) && groups[0]!.provider !== "chatgpt";
  if (isOneGroup) return <>{options(models, false)}</>;
  return <GroupedOptions groups={groups} pinned={pinned} />;
}
