// The UI packages desk ships. They register through the same API as any other
// package; turning one off is removing it from this list.
import { register, unregister, type DeskPackage } from "../slots.tsx";
import { chat } from "./chat.tsx";
import { chatView } from "./chat-view/index.ts";
import { connect } from "./connect.tsx";
import { envFiles } from "./env-files/index.tsx";
import { machines } from "./machines/index.ts";
import { panes } from "./panes/shell.tsx";
import { peers } from "./peers/package.ts";
import { pickers } from "./pickers.tsx";
import { approvals } from "./safety/approvals.tsx";
import { redaction } from "./safety/redact.tsx";
import { rewind } from "./safety/rewind.tsx";
import { settings } from "./settings/index.tsx";
import { threads } from "./threads/index.ts";
import { toolTimeline } from "./tools.tsx";

export const builtinPackages: DeskPackage[] = [threads, chatView, chat, toolTimeline, connect, panes, approvals, rewind, redaction, pickers, peers, envFiles, settings, machines];

// A package whose register throws is left out and listed here with why, so
// the rest of desk still loads and Settings can say what failed.
export const failedPackages: { id: string; error: string }[] = [];

export function registerPackages(packages: DeskPackage[]): void {
  for (const pkg of packages) {
    try {
      register(pkg);
    } catch (error) {
      failedPackages.push({ id: pkg.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

registerPackages(builtinPackages);
// In dev mode an edit to a package runs this module again: the old versions
// leave first, so the edited ones can register under the same ids.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const pkg of builtinPackages) unregister(pkg.id);
  });
}
