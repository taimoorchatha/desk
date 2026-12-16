// The UI packages desk ships. They register through the same API as any other
// package; turning one off is removing it from this list.
import { register, unregister, type DeskPackage } from "../slots.tsx";
import { chat } from "./chat.tsx";
import { connect } from "./connect.tsx";
import { panes } from "./panes/shell.tsx";
import { peers } from "./peers/package.ts";
import { pickers } from "./pickers.tsx";
import { approvals } from "./safety/approvals.tsx";
import { redaction } from "./safety/redact.tsx";
import { rewind } from "./safety/rewind.tsx";
import { settings } from "./settings.tsx";
import { toolTimeline } from "./tools.tsx";

export const builtinPackages: DeskPackage[] = [chat, toolTimeline, connect, panes, approvals, rewind, redaction, pickers, peers, settings];

for (const pkg of builtinPackages) register(pkg);
// In dev mode an edit to a package runs this module again: the old versions
// leave first, so the edited ones can register under the same ids.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const pkg of builtinPackages) unregister(pkg.id);
  });
}
