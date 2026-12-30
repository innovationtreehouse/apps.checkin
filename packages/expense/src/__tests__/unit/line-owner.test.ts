import { describe, expect, it } from "vitest";
import type { ExpenseState } from "../../db/schema";
import type { LineItemOwnerApprovalStatus } from "../../generated/prisma/enums";
import { assignMode, lineOwner, moveRefusal, systemApprovalChanges, type BucketFlip } from "../../lib/rules/lineOwner";

// Bucket 7 is org-level, 100 a program's.
const ORG_LEVEL = new Set([7]);
const card = { needsReimbursement: false, backfill: false, state: "owner_approval" as ExpenseState };
const approval = (budgetOwnerId: number | null, status: LineItemOwnerApprovalStatus, decidedByUserId: number | null = null, lineItemId = 1) =>
  ({ lineItemId, budgetOwnerId, status, decidedByUserId });

describe("systemApprovalChanges", () => {
  const change = (a: ReturnType<typeof approval>, flip?: BucketFlip, expense = card) => {
    const { approve, reopen } = systemApprovalChanges(expense, [a], ORG_LEVEL, flip);
    return { approve: approve.map((x) => x.lineItemId), reopen };
  };
  const approves = { approve: [1], reopen: [] };
  const reopens = { approve: [], reopen: [1] };
  const nothing = { approve: [], reopen: [] };

  it.each([
    ["an org-level line pending", approval(7, "pending"), approves],
    ["an org-level line FINANCE assigned", approval(7, "finance_assigned", 3), approves],
    ["an org-level line already approved by the system", approval(7, "approved"), nothing],
    ["an org-level line approved by a person", approval(7, "approved", 2), nothing],
    ["an org-level line with an exception", approval(7, "exception_raised", 2), nothing],
    ["an org-level line rejected", approval(7, "rejected", 3), nothing],
    ["a program line approved by the system", approval(100, "approved"), reopens],
    ["a program line approved by a person", approval(100, "approved", 2), nothing],
    ["a program line pending", approval(100, "pending"), nothing],
    ["a program line with an exception", approval(100, "exception_raised", 2), nothing],
    ["a line with no bucket", approval(null, "pending"), nothing],
  ])("%s", (_name, a, expected) => {
    expect(change(a)).toEqual(expected);
  });

  it.each([
    ["to a program bucket reopens the line's system approval", approval(7, "approved"), { bucketId: 7, orgLevel: false }, reopens],
    ["to a program bucket leaves the line pending", approval(7, "pending"), { bucketId: 7, orgLevel: false }, nothing],
    ["to org-level approves the pending line", approval(100, "pending"), { bucketId: 100, orgLevel: true }, approves],
    ["to org-level keeps the line's system approval", approval(100, "approved"), { bucketId: 100, orgLevel: true }, nothing],
    ["of another bucket to a program one still approves an org-level line", approval(7, "pending"), { bucketId: 100, orgLevel: false }, approves],
    ["of another bucket to org-level still reopens a program line", approval(100, "approved"), { bucketId: 7, orgLevel: true }, reopens],
  ])("a flip %s", (_name, a, flip, expected) => {
    expect(change(a, flip)).toEqual(expected);
  });

  it.each([
    ["a reimbursement", { ...card, needsReimbursement: true }],
    ["a backfill", { ...card, backfill: true }],
    ["an expense in QuickBooks", { ...card, state: "qb_complete" as const }],
    ["a skipped expense", { ...card, state: "qb_skipped" as const }],
    ["a rejected expense", { ...card, state: "rejected" as const }],
  ])("%s changes nothing", (_name, expense) => {
    expect(change(approval(7, "pending"), undefined, expense)).toEqual(nothing);
    expect(change(approval(100, "approved"), undefined, expense)).toEqual(nothing);
    expect(change(approval(7, "approved"), { bucketId: 7, orgLevel: false }, expense)).toEqual(nothing);
  });

  it("decides each line of an expense on its own, in order", () => {
    const lines = [approval(100, "approved", null, 1), approval(7, "pending", null, 2), approval(100, "approved", 2, 3), approval(100, "approved", null, 4), approval(7, "finance_assigned", 3, 5)];
    expect(systemApprovalChanges(card, lines, ORG_LEVEL)).toEqual({ approve: [lines[1], lines[4]], reopen: [1, 4] });
  });
});

describe("lineOwner", () => {
  const live = new Set([100]);
  it.each([
    ["a live mapped bucket", 100, false, 100],
    ["an archived mapped bucket", 999, false, null],
    ["no mapping", null, false, null],
    ["a backfill with a live mapped bucket", 100, true, 100],
    ["a backfill with an archived mapped bucket", 999, true, 999],
    ["a backfill with no mapping", null, true, null],
  ])("%s", (_name, mapped, backfill, expected) => {
    expect(lineOwner(mapped, backfill, live)).toBe(expected);
  });
});

describe("assignMode", () => {
  const notWaiting = { status: 400, message: "Expense is not in owner_approval state" };
  const noException = { status: 400, message: "Item is not in exception_raised status" };

  it("moves a system-approved line whatever the expense's state", () => {
    expect(assignMode({ state: "owner_approval", status: "approved", systemApproved: true })).toBe("moving");
    expect(assignMode({ state: "qb_pending", status: "approved", systemApproved: true })).toBe("moving");
  });

  it("settles an exception on an expense in owner approval", () => {
    expect(assignMode({ state: "owner_approval", status: "exception_raised", systemApproved: false })).toBe("settling");
  });

  it.each([
    ["an exception on an expense past owner approval", "qb_pending", "exception_raised", notWaiting],
    ["a line a person approved", "owner_approval", "approved", noException],
    ["a pending line", "owner_approval", "pending", noException],
    ["both, where the expense's state wins", "qb_pending", "approved", notWaiting],
  ] as const)("refuses %s", (_name, state, status, refusal) => {
    expect(assignMode({ state, status, systemApproved: false })).toMatchObject(refusal);
  });
});

describe("moveRefusal", () => {
  const movable = { state: "qb_pending", treasurerSigned: false, stillSystemApproved: true } as const;
  const signed = { status: 409, message: "The Treasurer has signed this line; its bucket no longer moves" };

  it("lets a line move while it is still the system's and unsigned", () => {
    expect(moveRefusal(movable)).toBeNull();
  });

  it.each([
    ["a closed expense", { state: "qb_complete" }, { status: 400, message: "Expense is qb_complete" }],
    ["a line the Treasurer signed", { treasurerSigned: true }, signed],
    ["a line the system no longer approves", { stillSystemApproved: false }, { status: 409, message: "This line changed; reload" }],
    ["a closed expense before a signed line", { state: "rejected", treasurerSigned: true }, { status: 400, message: "Expense is rejected" }],
    ["a signed line before a changed one", { treasurerSigned: true, stillSystemApproved: false }, signed],
  ] as const)("refuses %s", (_name, over, refusal) => {
    expect(moveRefusal({ ...movable, ...over })).toMatchObject(refusal);
  });
});
