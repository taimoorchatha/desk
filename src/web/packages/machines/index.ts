// Settings → Machines (docs/spec/cloud.md, Increment 2, FV): adds a desk on
// another machine you reach over SSH, one shown step at a time. FD registers
// it in packages/index.ts once the routes exist.
import { definePackage } from "../../slots.tsx";
import { MachinesSection } from "./list.tsx";

export const machines = definePackage({
  id: "machines",
  slots: { "settings.section": { id: "machines", title: "Machines", group: "Tools and safety", render: MachinesSection } },
});
