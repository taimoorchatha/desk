import { expect, test } from "bun:test";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { MachinesSection } from "../../src/web/packages/machines/list.tsx";

test("the machines package is registered, after Settings, with its section", () => {
  const ids = builtinPackages.map((pkg) => pkg.id);
  expect(ids.indexOf("machines")).toBeGreaterThan(ids.indexOf("settings"));
  const machines = builtinPackages.find((pkg) => pkg.id === "machines")!;
  expect(machines.slots).toEqual({ "settings.section": { id: "machines", title: "Machines", group: "Tools and safety", render: MachinesSection } });
});
