// The Settings page at #settings. Each package adds a section through the
// settings.section slot; this package adds its own sections the same way.
import { definePackage, Slot } from "../../slots.tsx";
import { AgentsSection } from "./agents.tsx";
import { AppearanceSection } from "./appearance.tsx";
import { BrowsersSection } from "./browsers.tsx";
import { ChatGptBackground } from "./chatgpt-background.tsx";
import { ConnectionSection } from "./connection.tsx";
import { ConnectorsSection } from "./connectors.tsx";
import { NewThreadDefaults } from "./defaults.tsx";
import { PackagesSection } from "./packages.tsx";
import { ProvidersSection } from "./providers.tsx";

function SettingsPage() {
  return (
    <div className="settings">
      <h1>Settings</h1>
      <Slot name="settings.section" />
    </div>
  );
}

export const settings = definePackage({
  id: "settings",
  slots: {
    page: { path: "settings", render: SettingsPage },
    "settings.section": [{ render: ConnectionSection }, { render: ProvidersSection }, { render: ChatGptBackground }, { render: AgentsSection }, { render: ConnectorsSection }, { render: AppearanceSection }, { render: NewThreadDefaults }, { render: PackagesSection }, { render: BrowsersSection }],
  },
});
