// Branches in the chat: start one from any message or reply.
import { definePackage } from "../../slots.tsx";
import { BranchActions } from "./actions.tsx";

export const branches = definePackage({ id: "branches", slots: { "event.action": { render: BranchActions } } });
