// Guard rails in view (docs/principles.md 6). The server side is
// src/permissions/guard-rails.ts and src/http/guard-rails.ts; this package
// only shows what they say and calls the restore route.
import { definePackage } from "../../slots.tsx";
import { LoosenedBadge } from "./badge.tsx";
import { GuardRailsSection } from "./section.tsx";

export const guardRails = definePackage({
  id: "guard-rails",
  slots: { "settings.section": { render: GuardRailsSection }, status: { render: LoosenedBadge } },
});
