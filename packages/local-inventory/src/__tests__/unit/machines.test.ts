import { describe, expect, it } from "vitest";
import {
  assertProvisionalTransition,
  assertMergeConflictTransition,
  WorkflowTransitionError,
} from "../../workflows/index";

// ── ProvisionalItem machine ──────────────────────────────────────────────────

describe("assertProvisionalTransition", () => {
  it("pending → approved via APPROVE", () => {
    expect(assertProvisionalTransition("pending", "APPROVE")).toBe("approved");
  });

  it("pending → rejected via REJECT", () => {
    expect(assertProvisionalTransition("pending", "REJECT")).toBe("rejected");
  });

  it("pending → mapped_to_existing via MAP_TO_EXISTING", () => {
    expect(assertProvisionalTransition("pending", "MAP_TO_EXISTING")).toBe("mapped_to_existing");
  });

  it("throws WorkflowTransitionError for approved → APPROVE (already final)", () => {
    expect(() => assertProvisionalTransition("approved", "APPROVE")).toThrow(WorkflowTransitionError);
  });

  it("throws WorkflowTransitionError for rejected → REJECT (already final)", () => {
    expect(() => assertProvisionalTransition("rejected", "REJECT")).toThrow(WorkflowTransitionError);
  });

  it("throws WorkflowTransitionError for rejected → APPROVE (no back-transition)", () => {
    expect(() => assertProvisionalTransition("rejected", "APPROVE")).toThrow(WorkflowTransitionError);
  });

  it("throws WorkflowTransitionError for mapped_to_existing → REJECT", () => {
    expect(() => assertProvisionalTransition("mapped_to_existing", "REJECT")).toThrow(WorkflowTransitionError);
  });
});

// ── MergeConflict machine ────────────────────────────────────────────────────

describe("assertMergeConflictTransition", () => {
  it("pending → resolved via RESOLVE", () => {
    expect(assertMergeConflictTransition("pending", "RESOLVE")).toBe("resolved");
  });

  it("throws WorkflowTransitionError for resolved → RESOLVE (already final)", () => {
    expect(() => assertMergeConflictTransition("resolved", "RESOLVE")).toThrow(WorkflowTransitionError);
  });
});
