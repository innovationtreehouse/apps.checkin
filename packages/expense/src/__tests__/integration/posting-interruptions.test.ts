/**
 * Money steps interrupted partway: a directory or QuickBooks failure, or another person acting at
 * the same moment. Each leaves the expense unposted or posted once, and never half-signed.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { fixture } from "@checkin/receipt-contract-fixtures";
import { Pacer, QuickBooksClient, qbKey, type QboPurchase } from "@checkin/quickbooks";
import { describeDb } from "../helpers/db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedLineItem, seedSubmitterSeat, signAllLines, ORG } from "../helpers/seed";
import { db, type Tx } from "../../db";
import type { SignoffDirectory } from "../../contract";
import { linkAssets } from "../../lib/capital-register";
import { recoverStrandedQbExpenses } from "../../lib/expense-qb-processor";
import { drainExpenseOutbox, postExpenseToQb } from "../../lib/expense-qb-poster";
import { lockExpense } from "../../lib/signoff-facts";
import { approveLine, approveLines, financeAssign } from "../../services/approvalService";
import { financeQueueRows } from "../../services/financeQueueService";
import { retryFailedPayload } from "../../services/intakeService";
import { linkReimburseeVendor } from "../../services/reimburseeVendorService";
import { holdBucketLines, setReimbursee, signLines } from "../../services/signoffService";

const FINANCE = principal(3, { isFinance: true });
const APPROVER = principal(2);
/** Person 2 approves bucket 100, 3 holds FINANCE, 5 is on the Board; person 1 submits every expense. */
const people = directory({ approvers: { 100: [2] }, finance: [3], board: [5] });
const expenseRow = (id: string) => db.expense.findUniqueOrThrow({ where: { id } });

/** `people`, with `method` failing on its `nth` call only. */
function failingOnce(method: "financeHolders" | "householdOf", nth: number): SignoffDirectory {
  let calls = 0;
  const count = () => {
    if (++calls === nth) throw new Error("directory down");
  };
  return {
    ...people,
    [method]: async (ids: number[]) => {
      count();
      return people[method](ids);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describeDb("a QuickBooks post interrupted", () => {
  const PAYMENT_ACCOUNT = "41";
  let purchases: QboPurchase[];
  let creates: number;
  /** Runs while QuickBooks answers the read a match is made from. */
  let onMatchRead: () => Promise<void>;
  let sweepReadFails: boolean;

  /** Every Purchase carrying an app key counts as created since any attempt. */
  async function quickBooks(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { intuit_tid: "tid" } });
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { TxnDate: string; AccountRef: { value: string }; PrivateNote: string; Line: { Amount: number }[] };
      const Id = String(5000 + creates++);
      purchases.push({ Id, TxnDate: body.TxnDate, TotalAmt: body.Line.reduce((sum, l) => sum + l.Amount, 0), AccountRef: body.AccountRef, PrivateNote: body.PrivateNote });
      return json({ Purchase: { Id } });
    }
    const query = new URL(String(input)).searchParams.get("query") ?? "";
    if (query.includes("FROM Preferences")) return json({ QueryResponse: { Preferences: [{ AccountingInfoPrefs: {} }] } });
    if (query.includes("FROM Bill")) return json({ QueryResponse: {} });
    if (query.includes("MetaData.CreateTime")) {
      if (sweepReadFails) return json({ Fault: { Error: [{ code: "4000" }] } }, 400);
      return json({ QueryResponse: { Purchase: purchases.filter((p) => p.PrivateNote) } });
    }
    await onMatchRead();
    return json({ QueryResponse: { Purchase: purchases } });
  }

  const posting = () => ({
    client: new QuickBooksClient({ current: async () => "tok" }, { env: "sandbox", realmId: "123" }, new Pacer({ perSecond: 1e6, maxInFlight: 1e6 })),
    paymentAccountId: PAYMENT_ACCOUNT, paymentType: "CreditCard" as const, tipAccountId: null, feeAccountId: null, prod: false, sweepIncomplete: async () => {},
  });

  beforeEach(async () => {
    purchases = [];
    creates = 0;
    onMatchRead = async () => {};
    sweepReadFails = false;
    vi.stubGlobal("fetch", vi.fn(quickBooks));
    vi.spyOn(console, "error").mockImplementation(() => {});
    bindPorts({ quickbooks: { posting: async () => posting() } });
    await db.expenseOrgSettings.create({ data: { orgId: ORG, qbPostingOnAt: new Date("2026-01-01") } });
  });

  /** A signed and approved $10 card charge in the outbox, dated `day`. */
  async function outboxed(day = "2026-09-10") {
    const id = await seedExpense({ state: "qb_complete", receiptTotalCents: 1_000, vendorName: "TEST-Acme" });
    await db.expense.update({ where: { id }, data: { receiptDate: day, isTestData: true } });
    const line = await seedLineItem(id, { totalPriceCents: 1_000, manualQbAccount: "60" });
    await db.expenseLineItem.update({ where: { id: line }, data: { resolvedQbAccount: "60", allocatedTaxCents: 0, allocatedShippingCents: 0, allocatedDiscountCents: 0 } });
    await seedApproval(id, line, { budgetOwnerId: 7, status: "approved" });
    await signAllLines(id);
    await db.expenseEvent.create({ data: { orgId: ORG, expenseId: id } });
    return id;
  }
  const handBooked = (Id: string): QboPurchase => ({ Id, TxnDate: "2026-09-10", TotalAmt: 10, AccountRef: { value: PAYMENT_ACCOUNT } });

  it("two hand-booked entries that both fit leave the choice to finance and create nothing", async () => {
    const id = await outboxed();
    purchases = [handBooked("8"), handBooked("9")];

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "AMBIGUOUS", qbTxnId: null });
    expect((await db.expenseAuditLog.findFirstOrThrow({ where: { expenseId: id, action: "qb_ambiguous" } })).notes).toBe("candidates: 8, 9");
    expect(creates).toBe(0);
  });

  it("an entry another expense claims during the match is not linked twice", async () => {
    const id = await outboxed();
    purchases = [handBooked("9")];
    onMatchRead = async () => void (await db.expenseQbClaim.create({ data: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "9" } }));

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "AMBIGUOUS", qbTxnId: null });
    expect(creates).toBe(0);
  });

  it("a sign-off read that fails before the claim sends nothing and leaves the expense to finance", async () => {
    const id = await outboxed();
    bindPorts({ signoff: failingOnce("financeHolders", 1), quickbooks: { posting: async () => posting() } });

    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbLastError: "directory down", qbClaimedAt: null, qbCreateAttemptedAt: null });
    expect(creates).toBe(0);
  });

  it("one expense the drain cannot start does not stop the next from posting", async () => {
    const [first, second] = [await outboxed("2026-09-10"), await outboxed("2026-09-11")];
    let opened = 0;
    // The drain opens QuickBooks once for itself, then once per expense.
    bindPorts({
      quickbooks: {
        posting: async () => {
          if (++opened === 2) throw new Error("token store down");
          return posting();
        },
      },
    });

    expect(await drainExpenseOutbox()).toMatchObject({ failed: 1, posted: 1 });
    expect(await expenseRow(first)).toMatchObject({ qbMatchState: "UNMATCHED", qbTxnId: null });
    expect(await expenseRow(second)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: "5000" });
    expect(purchases.map((p) => p.TotalAmt)).toEqual([10]);
  });

  it("a failed stray sweep is reported as failed, and what the run posted stays posted", async () => {
    const id = await outboxed();
    sweepReadFails = true;

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1, sweep: { failed: true } });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: "5000" });
  });

  it("an entry keyed to no known expense does not hide a real duplicate after it", async () => {
    const id = await outboxed();
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE", qbCreateAttemptedAt: new Date() } });
    purchases = ["gone", id].map((expenseId, i) => ({ ...handBooked(String(8 + i)), PrivateNote: `[checkin:${qbKey("expense", expenseId)}]` }));

    expect(await drainExpenseOutbox()).toMatchObject({ sweep: { entries: 2, flagged: 1, full: false } });
    const flags = await db.expenseFlag.findMany({ where: { kind: "QB_DUPLICATE_TO_VOID" } });
    expect(flags).toEqual([expect.objectContaining({ expenseId: id, observed: '["Purchase:9"]', checkedOffAt: null })]);
  });
});

describeDb("a batch of decisions interrupted", () => {
  /** A card charge with two lines in bucket 100, each with `status`. */
  async function twoLines(status: "pending" | "approved") {
    const id = await seedExpense({ state: "owner_approval" });
    const lines = [await seedLineItem(id), await seedLineItem(id)];
    const approvals: number[] = [];
    for (const line of lines) approvals.push(await seedApproval(id, line, { budgetOwnerId: 100, status, decidedByUserId: status === "approved" ? 2 : undefined }));
    return { id, lines, approvals };
  }

  it("a directory failure on the second line signs neither", async () => {
    const { id, lines } = await twoLines("approved");
    bindPorts({ signoff: failingOnce("householdOf", 2) });
    await expect(signLines(FINANCE, id, lines)).rejects.toThrow("directory down");
    expect(await db.expenseLineSignoff.count({ where: { expenseId: id } })).toBe(0);
  });

  it("a directory failure on the second line approves neither", async () => {
    const { id, approvals } = await twoLines("pending");
    bindPorts({ signoff: failingOnce("householdOf", 2) });
    await expect(approveLines(APPROVER, id, approvals)).rejects.toThrow("directory down");
    expect(await db.lineItemOwnerApproval.count({ where: { expenseId: id, status: "pending" } })).toBe(2);
  });

  it("a line is not approved once its expense has left the approval step", async () => {
    bindPorts({ signoff: people });
    const id = await seedExpense({ state: "qb_pending" });
    const approvalId = await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 100 });
    await expect(approveLine(APPROVER, id, approvalId)).rejects.toMatchObject({ status: 400 });
    expect((await db.lineItemOwnerApproval.findUniqueOrThrow({ where: { id: approvalId } })).status).toBe("pending");
  });

  it("the recovery sweep counts an expense that fails and still sends the next to the outbox", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ids: string[] = [];
    for (const submittedAt of [new Date("2026-05-01"), new Date("2026-05-02")]) {
      const id = await seedExpense({ state: "qb_pending", submittedAt });
      await seedLineItem(id, { manualQbAccount: "5000" });
      await signAllLines(id);
      ids.push(id);
    }
    // The first read covers the batch; the second is the first expense's own.
    bindPorts({ signoff: failingOnce("financeHolders", 2) });

    expect(await recoverStrandedQbExpenses()).toEqual({ checked: 2, failed: 1 });
    expect((await expenseRow(ids[0])).state).toBe("qb_pending");
    expect((await expenseRow(ids[1])).state).toBe("qb_complete");
    expect(await db.expenseEvent.findMany({ select: { expenseId: true } })).toEqual([{ expenseId: ids[1] }]);
  });
});

describeDb("naming who is paid after a signature", () => {
  it("clears the confirmation and the approval given while the payee was unknown", async () => {
    bindPorts({ signoff: people });
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true });
    const line = await seedLineItem(id);
    const approvalId = await seedApproval(id, line, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });
    await seedSubmitterSeat(line, 8);

    await expect(setReimbursee(ORG, id, { personId: 0 }, FINANCE)).rejects.toMatchObject({ status: 400 });
    expect(await db.expenseLineSignoff.count({ where: { expenseId: id } })).toBe(1);

    await setReimbursee(ORG, id, { personId: 7 }, FINANCE);
    expect(await expenseRow(id)).toMatchObject({ reimburseePersonId: 7, state: "owner_approval" });
    expect(await db.expenseLineSignoff.count({ where: { expenseId: id } })).toBe(0);
    expect(await db.lineItemOwnerApproval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: "pending", decidedByUserId: null });
    expect(await db.expenseAuditLog.findFirst({ where: { expenseId: id, action: "submitter_confirmation_voided" } })).toMatchObject({ userId: 3, fieldChanged: "reimbursee" });
  });
});

describeDb("two people acting at once", () => {
  /** Holds the expense's lock until `act` queues behind it, then runs `change` and commits; returns how `act` ended. */
  async function whileLocked(expenseId: string, act: () => Promise<unknown>, change: (tx: Tx) => Promise<unknown>) {
    const { acting } = await db.$transaction(async (tx) => {
      await lockExpense(tx, expenseId);
      const pid = await backendPid(tx);
      const acting = Promise.allSettled([act()]);
      await waitersBehind(db, pid);
      await change(tx);
      // Wrapped, so the transaction commits before anyone awaits what waits on it.
      return { acting };
    }, { timeout: 15_000 });
    return (await acting)[0];
  }
  const conflict = { status: "rejected", reason: { status: 409 } };

  it("a line moved to another bucket meanwhile stays there; the later move is refused", async () => {
    bindPorts({ signoff: directory({ orgLevel: [101, 200], finance: [3] }) });
    const id = await seedExpense({ state: "qb_pending" });
    const approvalId = await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 200, status: "approved" });

    const later = await whileLocked(id, () => financeAssign(FINANCE, id, approvalId, 100), (tx) => tx.lineItemOwnerApproval.update({ where: { id: approvalId }, data: { budgetOwnerId: 101 } }));

    expect(later).toMatchObject(conflict);
    expect(await db.lineItemOwnerApproval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ budgetOwnerId: 101, status: "approved" });
  });

  it("a bucket's rule does not change while a line is entering the bucket", async () => {
    const inBucket = async () => {
      const id = await seedExpense({ state: "owner_approval" });
      await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 101 });
      return id;
    };
    const change = vi.fn(async () => {});

    expect(await whileLocked(await inBucket(), () => holdBucketLines(101, false, change), inBucket)).toMatchObject(conflict);
    expect(change).not.toHaveBeenCalled();
  });

  it("one seeded asset is linked to one backfilled line, whoever asks second", async () => {
    const asset = await db.capitalAsset.create({ data: { orgId: ORG, assetNumber: "ITFA007", description: "Lathe", seeded: true } });
    const link = (tx: Tx, lineItemId: number) => linkAssets(tx, { userId: 3 }, ORG, { kind: "expense_line", expenseId: `e-${lineItemId}`, lineItemId }, ["ITFA7"]);

    const { second } = await db.$transaction(async (tx) => {
      await link(tx, 1);
      const pid = await backendPid(tx);
      const second = Promise.allSettled([db.$transaction((other) => link(other, 2))]);
      await waitersBehind(db, pid);
      return { second };
    }, { timeout: 15_000 });

    expect((await second)[0]).toMatchObject(conflict);
    expect(await db.capitalAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({ sourceLineItemId: 1, sourceExpenseId: "e-1", unitIndex: 0 });
  });

  it("two Vendors picked for one reimbursee at once leave one link", async () => {
    let waiting = 0;
    let release!: () => void;
    const bothPicked = new Promise<void>((resolve) => (release = resolve));
    const byId = async (id: string) => {
      if (++waiting === 2) release();
      await bothPicked;
      return { id, displayName: `Vendor ${id}` };
    };
    bindPorts({
      signoff: people,
      quickbooks: { vendors: { open: async () => ({ search: async () => [], byId, findOrCreate: async () => { throw new Error("nothing is created here"); } }) } },
    });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 9 });

    const results = await Promise.allSettled(["55", "56"].map((qbVendorId) => linkReimburseeVendor(ORG, id, { qbVendorId }, FINANCE)));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject(conflict);
    expect(await db.expenseReimburseeVendor.count()).toBe(1);
  });
});

describeDb("a stored receipt that cannot be built", () => {
  const receipt = fixture<{ receiptId: string; orgId: string; receiptTotalCents: number }>("S2-expense-receipt/all-recognized-gtin");
  const failedPayload = (payloadJson: string) =>
    db.receivedExpensePayload.create({ data: { orgId: ORG, receiptId: receipt.receiptId, payloadJson, status: "failed" } });

  it.each([
    ["is not JSON", "{", /no longer passes the receipt contract/],
    ["no longer adds up to its total", JSON.stringify({ ...receipt, receiptTotalCents: receipt.receiptTotalCents + 1 }), /add up to/],
  ])("a retry of a payload that %s records why and builds no expense", async (_case, payloadJson, reason) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await failedPayload(payloadJson);
    await expect(retryFailedPayload(receipt.receiptId)).rejects.toMatchObject({ status: 409 });
    expect(await db.expense.count()).toBe(0);
    expect(await db.receivedExpensePayload.findFirstOrThrow()).toMatchObject({ status: "failed", failureReason: expect.stringMatching(reason) });
  });

  it("an unreadable payload still shows in finance's queue, with no amount", async () => {
    await failedPayload("{");
    bindPorts({ signoff: people });
    expect(await financeQueueRows(FINANCE, "expenses")).toEqual([
      expect.objectContaining({ expenseId: null, receiptId: receipt.receiptId, vendorName: null, amountCents: 0 }),
    ]);
  });
});
