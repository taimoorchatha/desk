// Updates (docs/spec/update.md): a muted "Update available" in the status bar,
// and the switch for the daily check in Settings. Turned off, desk's server
// still answers /api/update, and nothing on the page asks it.
import { definePackage } from "../../slots.tsx";
import { UpdateAvailable } from "./status.tsx";
import { UpdateCheckSwitch } from "./switch.tsx";

export const updates = definePackage({
  id: "updates",
  slots: {
    status: { render: UpdateAvailable },
    "settings.section": { id: "updates", title: "Updates", group: "General", render: UpdateCheckSwitch },
  },
});
