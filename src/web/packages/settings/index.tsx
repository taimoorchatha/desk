// The Settings page at #settings. Each package adds a section through the
// settings.section slot; this package adds its own "New threads" the same way.
import { definePackage, Slot } from "../../slots.tsx";
import { NewThreadDefaults } from "./defaults.tsx";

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
    "settings.section": { render: NewThreadDefaults },
  },
});
