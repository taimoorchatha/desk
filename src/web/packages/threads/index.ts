// The thread list, drawn wherever a shell renders a panel of kind "threads".
import { definePackage } from "../../slots.tsx";
import { Sidebar } from "./sidebar.tsx";

export const threads = definePackage({ id: "threads", slots: { panel: { kind: "threads", render: Sidebar } } });
