// The UI packages desk ships. They register through the same API as any other
// package; turning one off is removing it from this list.
import type { DeskPackage } from "../slots.tsx";
import { chat } from "./chat.tsx";
import { toolTimeline } from "./tools.tsx";

export const builtinPackages: DeskPackage[] = [chat, toolTimeline];
