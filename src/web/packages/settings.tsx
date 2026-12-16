// The Settings page at #settings. It holds no settings of its own: each
// package adds a section through the settings.section slot.
import { definePackage, Slot } from "../slots.tsx";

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
  slots: { page: { path: "settings", render: SettingsPage } },
});
