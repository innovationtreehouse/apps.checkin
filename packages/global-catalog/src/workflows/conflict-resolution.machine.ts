/**
 * The conflict-resolution machine on `@checkin/lifecycle`'s step engine: a part two items claim,
 * from the report to a catalog manager's answer. A conflict has no status column: it is open until
 * `resolvedAt` is set, and `resolution` then names the answer, which is the state it rests in.
 */
import type * as lifecycle from "@checkin/lifecycle";
import { conflictResolutionEnum, type ConflictResolution } from "../db/schema";
import { logAs, type CatalogEngine } from "./engine";

export type ConflictState = "open" | ConflictResolution;
type StateColumn = "resolvedAt" | "resolution";
type Answer = "keepExisting" | "useProposed";

const answeredWith = (resolution: ConflictResolution): lifecycle.Step<CatalogEngine["typeMap"], "ReferenceConflict"> => ({
  where: { resolvedAt: null },
  data: (now) => ({ resolvedAt: now, resolution }),
});

export const conflictResolutionMachine: lifecycle.StepMachine<CatalogEngine, "ReferenceConflict", ConflictState, StateColumn, "id", Answer, Answer, "report", never> = {
  model: "ReferenceConflict",
  table: "reference_conflicts",
  key: ["id"],
  entity: "id",
  columns: ["resolvedAt", "resolution"],
  statuses: [],
  states: ["open", ...conflictResolutionEnum],
  classify: ({ resolvedAt, resolution }) => (resolvedAt === null ? "open" : (conflictResolutionEnum.find((r) => r === resolution) ?? null)),
  // The report is an upsert that sets neither column, so a receipt line reported twice keeps its first conflict.
  creates: { report: { to: "open", actor: "submitter", data: () => ({ resolvedAt: null, resolution: null }) } },
  steps: { keepExisting: answeredWith("keep_existing"), useProposed: answeredWith("use_proposed") },
  events: {
    keepExisting: { from: ["open"], to: "keep_existing", actor: "catalog manager", steps: ["keepExisting"] },
    useProposed:  { from: ["open"], to: "use_proposed", actor: "catalog manager", steps: ["useProposed"] },
  },
  removals: {},
  audit: logAs("reference_conflict"),
};

/** The event each of a reviewer's answers sends. */
export const ANSWERS: { readonly [R in ConflictResolution]: Answer } = { keep_existing: "keepExisting", use_proposed: "useProposed" };
