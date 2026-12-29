import { describe, expect, it } from "vitest";
import { qbKey } from "@checkin/quickbooks";
import { expectedOf, parseExpected, statusOf, type ExpectedDeposit } from "../../lib/intake";
import { expectedGap, missingRoles } from "../../lib/outbox";
import { closedNote, CLOSED_NOTE, rowKey } from "../../lib/sources";
import { matchWindow } from "../../lib/reconcile";
import type { PayoutReconciliation } from "../../generated/prisma/client";

const deposit: ExpectedDeposit = {
  txnDate: "2026-06-28",
  netCents: 900,
  bankRole: "BENEVITY_BANK",
  lines: [
    { accountId: "60", budgetOwnerId: 7, amountCents: 1000 },
    { accountId: "61", budgetOwnerId: null, amountCents: -100 },
  ],
};

describe("parseExpected", () => {
  it("keeps a valid deposit, in one key order whatever order it arrived in", () => {
    const shuffled = { lines: deposit.lines, bankRole: deposit.bankRole, netCents: 900, txnDate: "2026-06-28" } as ExpectedDeposit;
    expect(JSON.stringify(parseExpected(shuffled))).toBe(JSON.stringify(parseExpected(deposit)));
  });

  it.each([
    [{ txnDate: "28/06/2026" }, /YYYY-MM-DD/],
    [{ netCents: 0 }, /positive/],
    [{ bankRole: "NOPE" }, /books-map role/],
    [{ bankRole: "BENEVITY_FEES" }, /books-map role/],
    [{ lines: [{ role: "SHOPIFY_BANK", budgetOwnerId: null, amountCents: 900 }] }, /retired books-map role/],
    [{ lines: [] }, /at least one line/],
    [{ netCents: 901 }, /sum to 900/],
    [{ lines: [{ accountId: "60", budgetOwnerId: 0, amountCents: 900 }] }, /budgetOwnerId/],
    [{ lines: [{ role: "BENEVITY_FEES", budgetOwnerId: null, amountCents: 900 }] }, /QuickBooks account id/],
    [{ lines: [{ role: "BENEVITY_DONATIONS", budgetOwnerId: null, amountCents: 900 }] }, /QuickBooks account id/],
    [{ lines: [{ budgetOwnerId: null, amountCents: 900 }] }, /QuickBooks account id/],
    [{ lines: [{ accountId: "60", role: "BENEVITY_FEES", budgetOwnerId: null, amountCents: 900 }] }, /not both/],
    [{ lines: [{ accountId: "Donations", budgetOwnerId: null, amountCents: 900 }] }, /digits/],
  ])("refuses %j", (patch, message) => {
    expect(() => parseExpected({ ...deposit, ...patch } as ExpectedDeposit)).toThrow(message);
  });
});

describe("a deposit handed over before rules named accounts", () => {
  const legacy = { ...deposit, lines: [{ role: "BENEVITY_DONATIONS", budgetOwnerId: 7, amountCents: 1000 }, deposit.lines[1]] } as ExpectedDeposit;
  const feeLine = { ...deposit, lines: [deposit.lines[0], { role: "BENEVITY_FEES", budgetOwnerId: null, amountCents: -100 }] } as ExpectedDeposit;

  it("still reads from a stored row", () => {
    expect(expectedOf({ expected: legacy as never })?.lines[0]).toEqual({ role: "BENEVITY_DONATIONS", budgetOwnerId: 7, amountCents: 1000 });
  });

  it("goes to finance rather than booking on the role's account", () => {
    expect(expectedGap(legacy, () => undefined)).toMatch(/book it by hand or skip it/);
    expect(expectedGap(deposit, () => undefined)).toBeNull();
  });

  it("sends a stored fee line to finance rather than booking it on Benevity: fees", () => {
    expect(expectedGap(feeLine, () => undefined)).toMatch(/book it by hand or skip it/);
  });

  it("needs only the bank role for a deposit whose lines name their accounts", () => {
    expect(missingRoles({ source: "benevity", expected: deposit as never }, { BENEVITY_BANK: "1" })).toEqual([]);
    expect(missingRoles({ source: "benevity", expected: deposit as never }, {})).toEqual(["BENEVITY_BANK"]);
  });
});

describe("the first problem in a deposit, as a 400", () => {
  const line = { accountId: "60", budgetOwnerId: null, amountCents: 900 };
  const badDay = "txnDate must be YYYY-MM-DD";
  const badNet = "netCents must be a positive whole number";
  const badBudget = "line budgetOwnerId must be a positive integer or null";
  const refusal = (message: string) => expect.objectContaining({ name: "ServiceError", status: 400, message });
  const thrownBy = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    throw new Error("expected a refusal");
  };

  // Rows follow the order of the checks; both readers share every one.
  const problems: [string, object, string][] = [
    ["a date in another format", { txnDate: "28/06/2026" }, badDay],
    ["a month that does not exist", { txnDate: "2026-13-01" }, badDay],
    ["a net of zero", { netCents: 0 }, badNet],
    ["a net with a fraction", { netCents: 900.5 }, badNet],
    ["an unknown bank role", { bankRole: "NOPE" }, 'bankRole "NOPE" is not a books-map role'],
    ["no lines", { lines: [] }, "an expected deposit needs at least one line"],
    ["an account and a role", { lines: [{ ...line, role: "BENEVITY_FEES" }] }, "a line names an account or a role, not both"],
    ["an account that is not an id", { lines: [{ ...line, accountId: "Donations" }] }, "line accountId must be a QuickBooks id (digits only)"],
    ["a role still in use", { lines: [{ role: "SHOPIFY_BANK", budgetOwnerId: null, amountCents: 900 }] }, 'line role "SHOPIFY_BANK" is not a retired books-map role'],
    ["neither account nor role", { lines: [{ budgetOwnerId: null, amountCents: 900 }] }, "a line needs its QuickBooks account id"],
    ["a line amount with a fraction", { lines: [{ ...line, amountCents: 900.5 }] }, "line amountCents must be a whole number"],
    ["a budget bucket of zero", { lines: [{ ...line, budgetOwnerId: 0 }] }, badBudget],
    ["a budget bucket with a fraction", { lines: [{ ...line, budgetOwnerId: 1.5 }] }, badBudget],
    ["lines that do not sum to the net", { netCents: 901 }, "lines sum to 900, netCents is 901"],
    ["a bad date before a bad net", { txnDate: "28/06/2026", netCents: 0 }, badDay],
    ["a bad line before a wrong sum", { netCents: 901, lines: [{ ...line, budgetOwnerId: 0 }] }, badBudget],
    ["the first line's problem before the second's", { lines: [{ ...line, budgetOwnerId: 0 }, { ...line, accountId: "Donations" }] }, badBudget],
  ];

  it.each(problems)("refuses a new hand-over with %s", (_name, patch, message) => {
    expect(thrownBy(() => parseExpected({ ...deposit, ...patch } as ExpectedDeposit))).toEqual(refusal(message));
  });

  it.each(problems)("refuses a stored row with %s", (_name, patch, message) => {
    expect(thrownBy(() => expectedOf({ expected: { ...deposit, ...patch } as never }))).toEqual(refusal(message));
  });

  it("fails with a TypeError on a stored row that has no lines field", () => {
    expect(thrownBy(() => expectedOf({ expected: { ...deposit, lines: undefined } as never }))).toBeInstanceOf(TypeError);
  });

  it("reads no deposit from a row that holds none", () => {
    expect(expectedOf({ expected: null })).toBeNull();
  });

  it("rebuilds a stored deposit in one key order, leaving out empty text", () => {
    const stored = {
      memo: "June", bankRole: "BENEVITY_BANK", netCents: 900, txnDate: "2026-06-28",
      lines: [{ description: "Gifts", amountCents: 1000, budgetOwnerId: 7, accountId: "60" }, { description: "", amountCents: -100, budgetOwnerId: null, role: "BENEVITY_FEES" }],
    };
    expect(JSON.stringify(expectedOf({ expected: stored as never }))).toBe(
      '{"txnDate":"2026-06-28","netCents":900,"bankRole":"BENEVITY_BANK","lines":[{"accountId":"60","budgetOwnerId":7,"amountCents":1000,"description":"Gifts"},{"role":"BENEVITY_FEES","budgetOwnerId":null,"amountCents":-100}],"memo":"June"}',
    );
  });
});

const row = (over: Partial<PayoutReconciliation>) => ({ status: "WAITING", kind: null, resolution: null, origin: null, depositId: null, reason: null, qbNote: null, depositTxnDate: null, depositTotalCents: null, ...over }) as PayoutReconciliation;

describe("statusOf", () => {
  it("names each state the handing lane reads", () => {
    expect(statusOf(row({}))).toEqual({ state: "waiting" });
    expect(statusOf(row({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: "n" }))).toEqual({ state: "with_finance", kind: "NO_DEPOSIT", note: "n" });
    expect(statusOf(row({ status: "OPEN", kind: "DRIFT" }))).toEqual({ state: "drifted", note: null });
    expect(statusOf(row({ status: "RESOLVED", resolution: "DISMISSED", reason: "booked elsewhere" }))).toEqual({ state: "dismissed", reason: "booked elsewhere" });
    expect(statusOf(row({ status: "POSTED", origin: "created", depositId: "1", depositTxnDate: "2026-06-28", depositTotalCents: 900 })))
      .toEqual({ state: "booked", depositId: "1", txnDate: "2026-06-28", totalCents: 900 });
    expect(statusOf(row({ status: "RESOLVED", resolution: "MANUAL", origin: "matched", depositId: "2" }))).toMatchObject({ state: "matched", depositId: "2" });
  });
});

describe("per-source rules", () => {
  it("keys a Benevity row apart from a Shopify payout of the same key", () => {
    expect(rowKey({ source: "shopify", payoutGid: "P1" })).toBe(qbKey("income", "P1"));
    expect(rowKey({ source: "benevity", payoutGid: "P1" })).toBe(qbKey("income", "benevity:P1"));
  });

  it("gives a Benevity deposit donation's ±7-day window", () => {
    expect(matchWindow("2026-06-10", "benevity")).toEqual({ from: "2026-06-03", to: "2026-06-17" });
  });

  it("notes a Benevity deposit uploaded after switch-on but dated in closed books", () => {
    expect(closedNote({ source: "benevity", payoutDate: "2026-05-01" }, true)).toMatch(/Uploaded after posting was switched on, but dated 2026-05-01/);
    expect(closedNote({ source: "benevity", payoutDate: "2026-05-01" }, false)).toBe(CLOSED_NOTE);
    expect(closedNote({ source: "shopify", payoutDate: "2026-05-01" }, true)).toBe(CLOSED_NOTE);
  });
});
