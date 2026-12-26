// The UI packages desk ships. They register through the same API as any other
// package; turning one off is removing it from this list.
import { unregisterTurnedOff } from "../disabled-packages.ts";
import { registerPackages, unregister, type DeskPackage } from "../slots.tsx";
import { activity } from "./activity/index.ts";
import { branches } from "./branches/index.ts";
import { browser } from "./browser/index.ts";
import { chat } from "./chat.tsx";
import { chatView } from "./chat-view/index.ts";
import { children } from "./children/index.ts";
import { compaction } from "./compaction/index.ts";
import { connect } from "./connect.tsx";
import { context } from "./context/index.ts";
import { downloads } from "./downloads/index.tsx";
import { envFiles } from "./env-files/index.tsx";
import { guardRails } from "./guard-rails/index.ts";
import { importChats } from "./import/index.ts";
import { instructions } from "./instructions/index.ts";
import { machines } from "./machines/index.ts";
import { memory } from "./memory/index.ts";
import { needsYou } from "./needs-you/index.ts";
import { observe } from "./observe/index.ts";
import { palette } from "./palette/index.tsx";
import { panes } from "./panes/shell.tsx";
import { peers } from "./peers/package.ts";
import { pickers } from "./pickers.tsx";
import { pool } from "./pool/index.ts";
import { approvals } from "./safety/approvals.tsx";
import { redaction } from "./safety/redact.tsx";
import { rewind } from "./safety/rewind.tsx";
import { settings } from "./settings/index.tsx";
import { skills } from "./skills/index.ts";
import { tangents } from "./tangents/index.ts";
import { terminal } from "./terminal/index.ts";
import { threads } from "./threads/index.ts";
import { toolTimeline } from "./tools.tsx";
import { updates } from "./updates/index.ts";
import { workspace } from "./workspace/index.ts";
import { yolo } from "./yolo/index.ts";

export const builtinPackages: DeskPackage[] = [threads, needsYou, chatView, chat, toolTimeline, connect, panes, approvals, rewind, redaction, pickers, peers, envFiles, settings, machines, workspace, guardRails, palette, yolo, branches, tangents, pool, activity, updates, instructions, compaction, observe, terminal, children, browser, importChats, context, memory, downloads, skills];

registerPackages(builtinPackages);
// None on the first run: main.tsx turns packages off after this module loads.
unregisterTurnedOff();
// In dev mode an edit to a package runs this module again: the old versions
// leave first, so the edited ones can register under the same ids.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const pkg of builtinPackages) if (pkg) unregister(pkg.id);
  });
}
