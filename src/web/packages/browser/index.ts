// The agent's browser in the UI (docs/spec/browser.md, BR10): screenshots in
// the timeline as images, the chat's Browser panel with its live view, and
// Settings → Browser for agents, which installs Chromium.
// Nothing here renders a page's HTML (invariant 6).
import { definePackage } from "../../slots.tsx";
import { BrowserPanel } from "./panel.tsx";
import { ScreenshotStep } from "./screenshot.tsx";
import { BrowserSettings } from "./settings.tsx";
import "./browser.css";

export const browser = definePackage({
  id: "browser",
  slots: {
    "tool.renderer": { name: "browser_screenshot", render: ScreenshotStep },
    "chat.header": { render: BrowserPanel },
    "settings.section": { id: "browser", title: "Browser for agents", group: "Tools and safety", render: BrowserSettings },
  },
});
