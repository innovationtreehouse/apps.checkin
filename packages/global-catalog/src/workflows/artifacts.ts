import { stepTransitionsOf, transitionsOf, type MachineSpec } from "@checkin/lifecycle";
import { conflictResolutionMachine } from "./conflict-resolution.machine";
import { conversionChallengeMachine } from "./conversion-challenge.machine";
import { itemReferenceProposalMachine } from "./item-reference-proposal.machine";
import { provisionalProposalMachine } from "./provisional-proposal.machine";

/** One machine's review artifact. In every catalog machine the first state waits for a reviewer and the rest are final. */
const spec = (name: string, title: string, [open, ...final]: readonly string[], transitions: MachineSpec["transitions"]): MachineSpec => ({
  name,
  title,
  transitions,
  allStates: ["∅", open, ...final],
  initials: ["∅"],
  accepting: final,
  origins: ["∅"],
  origin: {
    source: "packages/global-catalog/src/workflows/artifacts.ts",
    regenerate: "npm run generate:lifecycle-artifacts -w @checkin/global-catalog",
    driftTest: "packages/global-catalog/src/__tests__/unit/lifecycleArtifacts.test.ts",
  },
});

/** The catalog machines' review artifacts. */
export const CATALOG_SPECS: readonly MachineSpec[] = [
  spec("catalog-provisional-proposal", "Catalog provisional proposal (ProvisionalItem.status)", provisionalProposalMachine.states, transitionsOf(provisionalProposalMachine)),
  spec("catalog-item-reference-proposal", "Catalog item-reference proposal (ItemReferenceProposal.status)", itemReferenceProposalMachine.states, transitionsOf(itemReferenceProposalMachine)),
  spec("catalog-conflict-resolution", "Catalog conflict resolution (ReferenceConflict.resolvedAt and resolution)", conflictResolutionMachine.states, stepTransitionsOf(conflictResolutionMachine)),
  spec("catalog-conversion-challenge", "Catalog conversion challenge (ConversionChallenge.status)", conversionChallengeMachine.states, transitionsOf(conversionChallengeMachine)),
];
