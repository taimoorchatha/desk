// The Settings page at #settings (page.tsx). Each package adds a section
// through the settings.section slot, naming its id (for #settings/<id>), its
// title and its group; this package adds its own sections the same way.
import { definePackage } from "../../slots.tsx";
import { AgentsSection } from "./agents.tsx";
import { AppearanceSection } from "./appearance.tsx";
import { BrowsersSection } from "./browsers.tsx";
import { ChatGptBackground } from "./chatgpt-background.tsx";
import { ConnectionSection } from "./connection.tsx";
import { ConnectorsSection } from "./connectors.tsx";
import { NewThreadDefaults } from "./defaults.tsx";
import { PackagesSection } from "./packages.tsx";
import { SettingsPage } from "./page.tsx";
import { ProvidersSection } from "./providers.tsx";

export const settings = definePackage({
  id: "settings",
  slots: {
    page: { path: "settings", render: SettingsPage },
    "settings.section": [
      { id: "connection", title: "Connection", group: "Models", render: ConnectionSection },
      { id: "providers", title: "Model providers", group: "Models", render: ProvidersSection },
      { id: "chatgpt", title: "ChatGPT", group: "Models", render: ChatGptBackground },
      { id: "agents", title: "Agents", group: "Models", render: AgentsSection },
      { id: "connectors", title: "Connectors", group: "Tools and safety", render: ConnectorsSection },
      { id: "appearance", title: "Appearance", group: "General", render: AppearanceSection },
      { id: "new-threads", title: "New threads", group: "Chats", render: NewThreadDefaults },
      { id: "packages", title: "Loaded packages", group: "Packages", render: PackagesSection },
      { id: "browsers", title: "Browsers signed in", group: "General", render: BrowsersSection },
    ],
  },
});
