/** The workflow engine refuses an event the machine does not handle — no database. */
import { describe, it, expect, vi } from "vitest";
import { WorkflowTransitionError } from "@checkin/workflows";
import { advanceWorkflowInTx } from "../../lib/workflow-engine";

describe("advanceWorkflowInTx", () => {
  it("throws on an event the current state does not handle and writes nothing", async () => {
    const tx = {
      expense: { updateMany: vi.fn() },
      expenseAuditLog: { create: vi.fn() },
      expenseOutcomeNotice: { createMany: vi.fn() },
    };

    await expect(advanceWorkflowInTx(tx as unknown as Parameters<typeof advanceWorkflowInTx>[0], {
      expenseId: "exp-1",
      currentState: "capital_review",
      event: { type: "APPROVAL_REOPENED" },
      actor: { userId: 1 },
      action: "state_transition",
    })).rejects.toBeInstanceOf(WorkflowTransitionError);

    expect(tx.expense.updateMany).not.toHaveBeenCalled();
    expect(tx.expenseAuditLog.create).not.toHaveBeenCalled();
    expect(tx.expenseOutcomeNotice.createMany).not.toHaveBeenCalled();
  });
});
