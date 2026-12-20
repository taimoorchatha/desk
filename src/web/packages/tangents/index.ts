// Tangents in the UI: /btw side questions and /subtask branches, which answer
// and work beside the chat without adding to it.
import { definePackage } from "../../slots.tsx";
import { TopicChips } from "./chip-line.tsx";
import { tangentCommands } from "./commands.ts";
import { panelCommands, panelKeys } from "./keys.ts";
import { tangentMenuItems } from "./menu.ts";
import { Tangents } from "./panel.tsx";

export const tangents = definePackage({ id: "tangents", slots: { "context.menu": tangentMenuItems, command: [...tangentCommands, ...panelCommands], keybinding: panelKeys, "chat.header": { render: Tangents }, "event.action": { render: TopicChips } } });
