import { transitionsOf, type MachineSpec } from "@checkin/lifecycle";
import { mergeConflictMachine } from "./merge-conflict.machine";
import { provisionalItemMachine } from "./provisional-item.machine";

const shared = {
  initials: ["∅"],
  origins: ["∅"],
  origin: {
    source: "packages/local-inventory/src/workflows/artifacts.ts",
    regenerate: "npm run generate:lifecycle-artifacts -w @checkin/local-inventory",
    driftTest: "packages/local-inventory/src/__tests__/unit/lifecycleArtifacts.test.ts",
  },
} as const;

/** The two machines' review artifacts. */
export const INVENTORY_SPECS: readonly MachineSpec[] = [
  {
    ...shared,
    name: "inventory-provisional-item",
    title: "Provisional item (InventoryProvisionalItem.status)",
    transitions: transitionsOf(provisionalItemMachine),
    allStates: ["∅", ...provisionalItemMachine.states],
    accepting: ["approved", "rejected", "mapped_to_existing"],
  },
  {
    ...shared,
    name: "inventory-merge-conflict",
    title: "Merge conflict (InventoryMergeConflict.status)",
    transitions: transitionsOf(mergeConflictMachine),
    allStates: ["∅", ...mergeConflictMachine.states],
    accepting: ["resolved"],
  },
];
