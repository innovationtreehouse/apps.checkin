/** What clearing a sign-off step does to an expense's lines, and when it may go back — pure, no database. */
import { describe, expect, it } from "vitest";
import { clearedMatchState, clearPlan, goBackRefusal, type ClearedStep } from "../../lib/rules/clearSteps";
import type { ExpenseQbMatchState } from "../../generated/prisma/enums";
import type { FilledSeat, Seat, SignoffFacts } from "../../lib/signoff";

// A reimbursement line that takes all three seats.
const facts: SignoffFacts = {
  kind: "reimbursement",
  submitterId: 1,
  reimburseeId: 1,
  approvers: [2],
  orgLevel: false,
  reimburseeIsMember: true,
  reimburseeHasAccount: true,
  reimburseeUnknown: false,
  finance: [3],
  board: [5],
  conflicted: [1],
  ownerHousehold: [],
  reimburseeSetter: null,
  seatedHouseholds: [],
  boardSeat: true,
  conflictedFinal: false,
  approved: true,
  approver: 2,
  expenseSigners: [],
};
const ALL: Seat[] = ["SUBMITTER", "TREASURER", "BOARD"];
const OPEN = 10;
const SIGNED = 20;
const KEPT = "BOARD,SUBMITTER,TREASURER";

const filledBy = (seats: Seat[]): FilledSeat[] => seats.map((seat, i) => ({ seat, signerUserId: i + 1 }));
const seat = (id: number, lineItemId: number, name: Seat) => ({ id, lineItemId, seat: name });
const approval = (id: number, lineItemId: number, status: "approved" | "pending" | "finance_assigned" = "approved") => ({ id, lineItemId, status });

type Input = Parameters<typeof clearPlan<ReturnType<typeof seat>, ReturnType<typeof approval>>>[0];
/** Line 10 waits for the Board; line 20 is fully signed. */
const plan = (over: Partial<Input> = {}) =>
  clearPlan({
    targets: [OPEN],
    from: "APPROVAL",
    state: "qb_pending",
    facts: new Map([[OPEN, facts], [SIGNED, facts]]),
    filled: new Map([[OPEN, filledBy(["SUBMITTER", "TREASURER"])], [SIGNED, filledBy(ALL)]]),
    keptRows: [],
    seats: [seat(1, OPEN, "SUBMITTER"), seat(2, OPEN, "TREASURER"), seat(3, SIGNED, "SUBMITTER"), seat(4, SIGNED, "TREASURER"), seat(5, SIGNED, "BOARD")],
    approvals: [approval(1, OPEN), approval(2, SIGNED)],
    ...over,
  });
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);

describe("clearPlan", () => {
  describe("a fully signed line", () => {
    it("is frozen: logged with its seats sorted, and nothing on it clears", () => {
      expect(plan({ targets: [SIGNED], from: "SUBMITTER" })).toEqual({ frozenToLog: [{ lineItemId: SIGNED, kept: KEPT }], voided: [], reopened: [], goesBack: false });
    });

    it("keeps its seats while another target clears", () => {
      const p = plan({ targets: [OPEN, SIGNED], from: "SUBMITTER" });
      expect(p.frozenToLog).toEqual([{ lineItemId: SIGNED, kept: KEPT }]);
      expect(ids(p.voided)).toEqual([1, 2]);
      expect(ids(p.reopened)).toEqual([1]);
    });

    it("needs only the seats its facts ask for", () => {
      const p = plan({ facts: new Map([[OPEN, { ...facts, boardSeat: false }]]) });
      expect(p).toEqual({ frozenToLog: [{ lineItemId: OPEN, kept: "SUBMITTER,TREASURER" }], voided: [], reopened: [], goesBack: false });
    });

    it.each([
      ["the same seats", [{ lineItemId: SIGNED, valueBefore: KEPT }], false],
      ["different seats", [{ lineItemId: SIGNED, valueBefore: "SUBMITTER,TREASURER" }], true],
      ["the same seats latest and different ones earlier", [{ lineItemId: SIGNED, valueBefore: KEPT }, { lineItemId: SIGNED, valueBefore: "TREASURER" }], false],
      ["different seats latest and the same ones earlier", [{ lineItemId: SIGNED, valueBefore: "TREASURER" }, { lineItemId: SIGNED, valueBefore: KEPT }], true],
      ["the same seats on another line only", [{ lineItemId: OPEN, valueBefore: KEPT }], true],
    ])("already logged with %s", (_name, keptRows, logs) => {
      expect(plan({ targets: [SIGNED], keptRows }).frozenToLog).toEqual(logs ? [{ lineItemId: SIGNED, kept: KEPT }] : []);
    });
  });

  it.each<[ClearedStep, number[], number[], boolean]>([
    ["SUBMITTER", [1, 2, 3], [1], true],
    ["APPROVAL", [2, 3], [1], true],
    ["TREASURER", [2, 3], [], false],
  ])("from %s voids seats %j and reopens approvals %j", (from, voided, reopened, goesBack) => {
    // The Submitter seat is missing from `filled`, so the line with every seat row still clears.
    const p = plan({
      from,
      filled: new Map([[OPEN, filledBy(["TREASURER", "BOARD"])]]),
      seats: [seat(1, OPEN, "SUBMITTER"), seat(2, OPEN, "TREASURER"), seat(3, OPEN, "BOARD")],
    });
    expect(ids(p.voided)).toEqual(voided);
    expect(ids(p.reopened)).toEqual(reopened);
    expect(p.goesBack).toBe(goesBack);
  });

  it("clears a target with no facts, whatever seats it holds", () => {
    const p = plan({ targets: [SIGNED], facts: new Map(), from: "SUBMITTER" });
    expect(p.frozenToLog).toEqual([]);
    expect(ids(p.voided)).toEqual([3, 4, 5]);
    expect(ids(p.reopened)).toEqual([2]);
  });

  it("leaves lines that are not targets alone", () => {
    expect(plan({ targets: [] })).toEqual({ frozenToLog: [], voided: [], reopened: [], goesBack: false });
  });

  it.each(["pending", "finance_assigned"] as const)("reopens no %s approval, and the expense stays while its seats void", (status) => {
    const p = plan({ approvals: [approval(1, OPEN, status)] });
    expect(ids(p.voided)).toEqual([2]);
    expect(p.reopened).toEqual([]);
    expect(p.goesBack).toBe(false);
  });

  it.each([
    ["capital_review", true],
    ["set_depreciation_cycle", true],
    ["qb_pending", true],
    ["qb_on_hold", true],
    ["qb_error", true],
    ["owner_approval", false],
    ["qb_complete", false],
  ])("a reopened approval in %s: goes back is %s", (state, goesBack) => {
    const p = plan({ state });
    expect(ids(p.reopened)).toEqual([1]);
    expect(p.goesBack).toBe(goesBack);
  });
});

describe("goBackRefusal", () => {
  const IN_QB = "The expense is already in QuickBooks; correct it there";
  const CAPITAL = "The expense's capital review has opened; it cannot go back";
  const open: Parameters<typeof goBackRefusal>[0] = { state: "qb_pending", qbMatchState: "UNMATCHED", qbTxnId: null, hasCapitalLine: false };

  it.each<[string, Partial<Parameters<typeof goBackRefusal>[0]>, string | null]>([
    ["an open expense", {}, null],
    ["a skipped one", { qbMatchState: "SKIPPED" }, null],
    ["a failed post", { qbMatchState: "POST_FAILED" }, null],
    ["an entry being booked", { qbMatchState: "POSTING" }, IN_QB],
    ["an entry the app created", { qbMatchState: "CREATED" }, IN_QB],
    ["a matched entry", { qbMatchState: "MATCHED" }, IN_QB],
    ["a stored entry id alone", { qbTxnId: "42" }, IN_QB],
    ["capital review", { state: "capital_review" }, CAPITAL],
    ["the depreciation cycle", { state: "set_depreciation_cycle" }, CAPITAL],
    ["a capital line", { hasCapitalLine: true }, CAPITAL],
    ["both refusals: QuickBooks comes first", { state: "capital_review", qbMatchState: "CREATED", hasCapitalLine: true }, IN_QB],
  ])("%s", (_name, over, refusal) => {
    expect(goBackRefusal({ ...open, ...over })).toBe(refusal);
  });
});

describe("clearedMatchState", () => {
  it.each<[before: ExpenseQbMatchState, after: string]>([
    ["SKIPPED", "SKIPPED"],
    ["UNMATCHED", "UNMATCHED"],
    ["POST_FAILED", "UNMATCHED"],
    ["NEEDS_FINANCE", "UNMATCHED"],
  ])("%s becomes %s", (before, after) => {
    expect(clearedMatchState(before)).toBe(after);
  });
});
