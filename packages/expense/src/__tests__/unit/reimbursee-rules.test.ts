import { describe, expect, it } from "vitest";
import type { ExpenseState } from "../../db/schema";
import { lockedReimburseeRefusal, reimburseeStateRefusal, sameNameRefusal } from "../../lib/rules/reimbursee";
import { reimburseeUnknown } from "../../lib/signoff";

interface Row {
  needsReimbursement: boolean;
  backfill: boolean;
  state: ExpenseState;
  reimburseePersonId: number | null;
}

/** An open reimbursement whose reimbursee is unknown, as the service hands it to the rules. */
const facts = (over: Partial<Row> = {}) => {
  const row: Row = { needsReimbursement: true, backfill: false, state: "owner_approval", reimburseePersonId: null, ...over };
  return { ...row, reimburseeUnknown: reimburseeUnknown(row) };
};

const NOT_REIMBURSEMENT = { status: 400, message: "Expense is not a reimbursement" };
const BACKFILLED = { status: 400, message: "A backfilled expense is already booked; it takes no reimbursee" };
const KNOWN = { status: 409, message: "The reimbursee is already set and cannot be changed" };
const closed = (state: ExpenseState) => ({ status: 400, message: `Expense is ${state}` });

describe("reimburseeStateRefusal", () => {
  it.each([
    ["an open reimbursement with no reimbursee", {}, null],
    ["one waiting for QuickBooks", { state: "qb_pending" }, null],
    ["a card charge", { needsReimbursement: false }, NOT_REIMBURSEMENT],
    ["a backfill", { backfill: true }, BACKFILLED],
    ["a posted expense", { state: "qb_complete" }, closed("qb_complete")],
    ["a skipped expense", { state: "qb_skipped" }, closed("qb_skipped")],
    ["a rejected expense", { state: "rejected" }, closed("rejected")],
    ["a known reimbursee", { reimburseePersonId: 7 }, KNOWN],
    ["a backfilled card charge", { needsReimbursement: false, backfill: true }, NOT_REIMBURSEMENT],
    ["a closed card charge", { needsReimbursement: false, state: "rejected" }, NOT_REIMBURSEMENT],
    ["a closed backfill", { backfill: true, state: "qb_complete" }, BACKFILLED],
    ["a backfill with a known reimbursee", { backfill: true, reimburseePersonId: 7 }, BACKFILLED],
    ["a closed expense with a known reimbursee", { state: "qb_complete", reimburseePersonId: 7 }, closed("qb_complete")],
  ] satisfies [string, Partial<Row>, unknown][])("answers %s", (_name, over, expected) => {
    expect(reimburseeStateRefusal(facts(over))).toEqual(expected);
  });
});

describe("lockedReimburseeRefusal", () => {
  it.each([
    ["an open reimbursement with no reimbursee", {}, null],
    ["a closed expense", { state: "rejected" }, closed("rejected")],
    ["a known reimbursee", { reimburseePersonId: 7 }, KNOWN],
    ["a closed expense with a known reimbursee", { state: "qb_skipped", reimburseePersonId: 7 }, closed("qb_skipped")],
    ["an expense that became a card charge as one already set", { needsReimbursement: false }, KNOWN],
    ["an expense that became a backfill as one already set", { backfill: true }, KNOWN],
    ["a closed card charge by its state", { needsReimbursement: false, state: "qb_complete" }, closed("qb_complete")],
  ] satisfies [string, Partial<Row>, unknown][])("answers %s", (_name, over, expected) => {
    expect(lockedReimburseeRefusal(facts(over))).toEqual(expected);
  });
});

describe("sameNameRefusal", () => {
  const CALLER = 1;
  const RELATIVE = 2;
  const ownHousehold = new Set([CALLER, RELATIVE]);
  const adult = (personId: number) => ({ personId, isAdult: true });
  const noAge = (personId: number) => ({ personId, isAdult: false });

  it("is null when the directory names nobody, as when only a known child has the name", () => {
    expect(sameNameRefusal([], ownHousehold)).toBeNull();
  });

  it.each([
    ["an adult", [adult(10)], { canPick: true, ageMissing: false, inOwnHousehold: false }],
    ["someone with no age on file", [noAge(10)], { canPick: false, ageMissing: true, inOwnHousehold: false }],
    ["an adult and someone with no age", [adult(10), noAge(11)], { canPick: true, ageMissing: true, inOwnHousehold: false }],
    ["the caller alone", [adult(CALLER)], { canPick: false, ageMissing: false, inOwnHousehold: true }],
    ["a relative alone", [adult(RELATIVE)], { canPick: false, ageMissing: false, inOwnHousehold: true }],
    ["a relative with no age alone", [noAge(RELATIVE)], { canPick: false, ageMissing: false, inOwnHousehold: true }],
    ["a relative beside an adult", [adult(RELATIVE), adult(10)], { canPick: true, ageMissing: false, inOwnHousehold: true }],
    ["a relative beside someone with no age", [adult(RELATIVE), noAge(10)], { canPick: false, ageMissing: true, inOwnHousehold: true }],
    ["a relative beside both", [noAge(RELATIVE), adult(10), noAge(11)], { canPick: true, ageMissing: true, inOwnHousehold: true }],
  ])("describes a name held by %s", (_name, matches, expected) => {
    expect(sameNameRefusal(matches, ownHousehold)).toEqual(expected);
  });
});
