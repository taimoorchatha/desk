// Project instructions (docs/spec/memory.md): the chat header's line. The
// new-chat question is imported by New thread; the server side is
// src/instructions/ and src/http/instructions.ts.
import { definePackage } from "../../slots.tsx";
import { InstructionsHeader } from "./header.tsx";
import "./instructions.css";

export const instructions = definePackage({
  id: "instructions",
  slots: { "chat.header": { render: InstructionsHeader } },
});
