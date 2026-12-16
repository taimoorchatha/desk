// The chat view: a thread's messages and its composer, drawn wherever a shell
// renders a panel of kind "chat".
import { definePackage } from "../../slots.tsx";
import { Chat } from "./chat.tsx";

export const chatView = definePackage({ id: "chat-view", slots: { panel: { kind: "chat", render: Chat } } });
