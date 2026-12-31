import type { ReceiptState } from "@checkin/receipt-types";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import { Prisma } from "../../generated/prisma/client";
import { pushReceipt, runFullFlow } from "../../lib/receipt-flow";
import { receiptService } from "../../services/receiptService";
import { describeDb, placeIn } from "../helpers/db";
import { ALICE, BOB, FINANCE, actAs, actions, clearAll, configure, manualDetails, recordingPorts, shownNow, stateOf, textFile, uploadRead } from "../helpers/setup";

let ports: ReturnType<typeof recordingPorts>;

beforeEach(async () => {
  await clearAll();
  ports = recordingPorts();
  configure({ receiptSink: ports.receiptSink });
  actAs(ALICE);
});

/** ALICE's balanced receipt, never delivered, moved straight to `state`. */
async function receiptIn(state: ReceiptState, detail: Prisma.ReceiptDetailUncheckedUpdateInput = {}): Promise<string> {
  const r = await uploadRead(textFile(), "text/plain", { details: manualDetails() });
  await db.receipt.update({ where: { id: r.id }, data: { pushedAt: null } });
  await placeIn({ id: r.id }, state, { ...detail });
  ports.calls.pushes.length = 0;
  return r.id;
}

const setState = (id: string, state: string) => Prisma.sql`UPDATE receipt_details SET stage = ${state}::receipt_state WHERE id = ${id}`;

const line = (set: Prisma.Sql) => (id: string) => Prisma.sql`UPDATE receipt_line_items SET ${set} WHERE receipt_id = ${id}`;
const detail = (set: Prisma.Sql) => (id: string) => Prisma.sql`UPDATE receipt_details SET ${set} WHERE id = ${id}`;

/** A change to each figure a confirmation or an approval stands for. */
const claimed = [
  ["total", detail(Prisma.sql`receipt_total_cents = 4500`)],
  ["date", detail(Prisma.sql`receipt_date = '2026-01-02'`)],
  ["dollar total", detail(Prisma.sql`usd_total_cents = 4500`)],
  ["line amount", line(Prisma.sql`total_price_cents = 4500`)],
] as const;

/**
 * Runs `action` while another transaction holds `statements` uncommitted, and commits them once
 * `action` waits on their locks: the competing write lands between the action's read and its write.
 */
async function racing<T>(statements: Prisma.Sql[], action: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let held!: (pid: number) => void;
  const isHeld = new Promise<number>((r) => (held = r));
  const holder = db.$transaction(
    async (tx) => {
      for (const s of statements) await tx.$executeRaw(s);
      held(await backendPid(tx));
      await released;
    },
    { timeout: 20_000 },
  );
  const holderPid = await isHeld;
  const result = Promise.allSettled([action()]).then(([r]) => r);
  try {
    await waitersBehind(db, holderPid);
  } finally {
    release();
    await holder;
  }
  return result;
}

describeDb("a state change racing the receipt flow", () => {
  it("a discard that commits while the flow finalizes stands: nothing is finalized or delivered", async () => {
    const id = await receiptIn("uploaded", { reviewedAt: new Date() });
    const result = await racing([setState(id, "discarded")], () => runFullFlow(id, null));
    expect(result.status).toBe("fulfilled");
    expect(await stateOf(id)).toBe("discarded");
    expect(ports.calls.pushes).toHaveLength(0);
  });

  it("a reject that commits while the flow moves the receipt on stands", async () => {
    const id = await receiptIn("uploaded");
    await racing([setState(id, "rejected")], () => runFullFlow(id, null));
    expect(await stateOf(id)).toBe("rejected");
  });

  it("the flow leaves a receipt discarded before it ran as it is", async () => {
    const id = await receiptIn("discarded");
    await runFullFlow(id, null);
    expect(await stateOf(id)).toBe("discarded");
  });

  it("push delivers only a receipt that is still finalized", async () => {
    const id = await receiptIn("rejected");
    expect(await pushReceipt(id, null)).toBe(false);
    expect(ports.calls.pushes).toHaveLength(0);
    expect(await actions(id)).not.toContain("push_failed");
  });

  it("two pushes at once deliver the receipt once, with one pushed audit row", async () => {
    const id = await receiptIn("receipt_finalized");
    const pushedRows = async () => (await actions(id)).filter((a) => a === "pushed").length;
    const before = await pushedRows();
    expect(await Promise.all([pushReceipt(id, null), pushReceipt(id, null)])).toEqual([true, true]);
    expect(ports.calls.pushes.filter((p) => p.receiptId === id)).toHaveLength(1);
    expect(await pushedRows()).toBe(before + 1);
    expect(await db.receipt.findUniqueOrThrow({ where: { id }, select: { pushedAt: true } })).not.toEqual({ pushedAt: null });
  });

  it("when the first of two pushes fails, the second delivers and the receipt ends delivered and not stuck", async () => {
    const id = await receiptIn("receipt_finalized");
    let failNext = true;
    configure({
      receiptSink: {
        ingestReceipt: async (r: Parameters<typeof ports.receiptSink.ingestReceipt>[0]) => {
          ports.calls.pushes.push(r);
          if (!failNext) return { id: 1, state: "pending_review", created: true };
          failNext = false;
          throw new Error("workflow-mapping down");
        },
      },
    });
    expect((await Promise.all([pushReceipt(id, null), pushReceipt(id, null)])).sort()).toEqual([false, true]);
    expect(ports.calls.pushes.filter((p) => p.receiptId === id)).toHaveLength(2);
    expect(await db.receipt.findUniqueOrThrow({ where: { id }, select: { firstFailedAt: true, lastError: true } })).toEqual({ firstFailedAt: null, lastError: null });
    expect((await actions(id)).slice(-2)).toEqual(["push_failed", "pushed"]);
  });
});

describeDb("two transitions from one state", () => {
  it("a reject read before a finalize commits answers 409 and the finalize stands", async () => {
    const id = await receiptIn("financial_review");
    actAs(FINANCE);
    const result = await racing([setState(id, "receipt_finalized")], () => receiptService.rejectFinancial(id, "late"));
    expect(result).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(await stateOf(id)).toBe("receipt_finalized");
  });

  it("a discard read before a confirm commits answers 409 and the confirm stands", async () => {
    const id = await receiptIn("submitter_review");
    const result = await racing([setState(id, "uploaded")], () => receiptService.discard(id, "submitter"));
    expect(result).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(await stateOf(id)).toBe("uploaded");
  });
});

describeDb("a finance approval queued behind another write decides from the receipt under the lock", () => {
  const inEuros = { currency: "EUR" };
  const change = (id: string, set: Prisma.Sql) => Prisma.sql`UPDATE receipt_details SET ${set} WHERE id = ${id}`;
  const detailOf = (id: string) => db.receiptDetail.findUniqueOrThrow({ where: { id } });
  const reviewOf = (id: string) => db.receiptFinanceReview.findUnique({ where: { receiptId: id } });

  it("a receipt back in finance review with a new confirmation and no dollar total is sent to be confirmed in the dollars typed", async () => {
    const id = await receiptIn("financial_review", { ...inEuros, usdTotalCents: 100, reviewedAt: new Date("2026-01-01"), reviewedByUserId: ALICE.id });
    await db.receipt.update({ where: { id }, data: { needsReimbursement: true, reimbursementFor: "Alice Adams", reimburseePersonId: ALICE.id } });
    const shown = { ...(await shownNow(id)), usdTotalCents: null };
    actAs(FINANCE);
    const result = await racing([change(id, Prisma.sql`usd_total_cents = NULL, reviewed_at = now()`)], () => receiptService.approveFinancial(id, { shown, usdTotal: 1 }));
    expect(result.status).toBe("fulfilled");
    expect(await detailOf(id)).toMatchObject({ stage: "submitter_review", usdTotalCents: 100, reviewedAt: null });
    expect(await actions(id)).toContain("submitter_confirmation_voided");
    expect(await db.receiptAuditLog.findMany({ where: { receiptId: id, action: "usd_total_entered" } })).toEqual([
      expect.objectContaining({ valueBefore: null, valueAfter: "100" }),
    ]);
    expect(ports.calls.pushes).toHaveLength(0);
  });

  it("records the tax and the review reasons of the figures it approves", async () => {
    const id = await receiptIn("financial_review", inEuros);
    const shown = { ...(await shownNow(id)), taxCents: 500, receiptDate: "2999-01-01" };
    actAs(FINANCE);
    await racing([change(id, Prisma.sql`tax_cents = 500, receipt_date = '2999-01-01'`)], () => receiptService.approveFinancial(id, { shown, usdTotal: 25 }));
    expect(await reviewOf(id)).toMatchObject({ outcome: "approved", taxCents: 500, reasons: ["future_date", "foreign_currency"] });
  });

  it("a dollar total for a receipt now in US dollars is refused and nothing is written", async () => {
    const id = await receiptIn("financial_review", inEuros);
    const shown = { ...(await shownNow(id)), currency: "USD" };
    actAs(FINANCE);
    const result = await racing([change(id, Prisma.sql`currency = 'USD'`)], () => receiptService.approveFinancial(id, { shown, usdTotal: 25 }));
    expect(result).toMatchObject({ status: "rejected", reason: { status: 400, message: "This receipt is already in US dollars" } });
    expect(await detailOf(id)).toMatchObject({ stage: "financial_review", usdTotalCents: null, approvedAt: null });
    expect(await reviewOf(id)).toBeNull();
  });

  it("an approver who became the person reimbursed is refused, and the refusal stays on the record", async () => {
    const id = await receiptIn("financial_review");
    actAs(FINANCE);
    const result = await racing(
      [change(id, Prisma.sql`stage = stage`), Prisma.sql`UPDATE receipts SET needs_reimbursement = true, reimbursee_person_id = ${FINANCE.id} WHERE id = ${id}`],
      () => receiptService.approveFinancial(id),
    );
    expect(result).toMatchObject({ status: "rejected", reason: { status: 403 } });
    expect(await stateOf(id)).toBe("financial_review");
    expect(await db.receiptAuditLog.findMany({ where: { receiptId: id, action: "decision_refused" } })).toEqual([
      expect.objectContaining({ userId: FINANCE.id, valueAfter: "approve" }),
    ]);
  });

  it("a receipt that left finance review while the approval waited answers 409 and keeps its state", async () => {
    const id = await receiptIn("financial_review");
    actAs(FINANCE);
    const result = await racing([setState(id, "rejected")], () => receiptService.approveFinancial(id));
    expect(result).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(await stateOf(id)).toBe("rejected");
    expect(await reviewOf(id)).toBeNull();
  });
});

describeDb("a finance approval of figures that changed after the page loaded", () => {
  const CHANGED = { status: 409, message: "This receipt changed since you opened it; check it and approve again" };
  const nothingWritten = async (id: string) => {
    expect(await db.receiptDetail.findUniqueOrThrow({ where: { id } })).toMatchObject({ stage: "financial_review", approvedAt: null });
    expect(await db.receiptFinanceReview.findUnique({ where: { receiptId: id } })).toBeNull();
    expect(await actions(id)).not.toContain("financial_approved");
    expect(ports.calls.pushes).toHaveLength(0);
  };

  it.each(claimed)("is refused when the %s changed, and nothing is written", async (_what, change) => {
    const id = await receiptIn("financial_review");
    const shown = await shownNow(id);
    await db.$executeRaw(change(id));
    actAs(FINANCE);
    await expect(receiptService.approveFinancial(id, { shown })).rejects.toMatchObject(CHANGED);
    await nothingWritten(id);
  });

  it("is refused when the change commits while the approval waits for the row", async () => {
    const id = await receiptIn("financial_review");
    const shown = await shownNow(id);
    actAs(FINANCE);
    const result = await racing([detail(Prisma.sql`receipt_total_cents = 4500`)(id)], () => receiptService.approveFinancial(id, { shown }));
    expect(result).toMatchObject({ status: "rejected", reason: CHANGED });
    await nothingWritten(id);
  });

  it("is refused when the request names no figures", async () => {
    const id = await receiptIn("financial_review");
    actAs(FINANCE);
    await expect(receiptService.approveFinancial(id)).rejects.toMatchObject(CHANGED);
    await nothingWritten(id);
  });

  it("is accepted when only the retailer and a part number changed", async () => {
    const id = await receiptIn("financial_review");
    const shown = await shownNow(id);
    await db.$executeRaw(detail(Prisma.sql`retailer = 'Acme Tools'`)(id));
    await db.$executeRaw(line(Prisma.sql`part_number = 'B-1'`)(id));
    actAs(FINANCE);
    await receiptService.approveFinancial(id, { shown });
    expect(await actions(id)).toContain("financial_approved");
  });
});

describeDb("a confirmation of figures that changed after the page loaded", () => {
  const CHANGED = { status: 409, message: "This receipt changed since you opened it; check it and confirm again" };
  const BOARD = { ...FINANCE, id: 901, isBoardMember: true };
  const reimbursees = {
    search: async () => [],
    byId: async (personId: number) => ({ id: personId, name: "Bob Baker", isAdult: true }),
    withoutAccount: async (ids: number[]) => ids,
    named: async () => [],
    addNonMemberAdult: async (name: string) => ({ id: 301, name, isAdult: true }),
  };

  const confirms = [
    ["the uploader", ALICE, (id: string, shown: unknown) => receiptService.submitterConfirm(id, shown)],
    ["the person reimbursed", BOB, (id: string, shown: unknown) => receiptService.confirmAsReimbursee(id, shown)],
    ["a Board member on their behalf", BOARD, (id: string, shown: unknown) => receiptService.confirmAsReimbursee(id, shown, "no account")],
  ] as const;

  /** A reimbursement waiting for `by` to confirm it. */
  async function waitingFor(by: { id: number }): Promise<string> {
    configure({ receiptSink: ports.receiptSink, reimbursees });
    const id = await receiptIn("submitter_review");
    const reimbursee = by.id === ALICE.id ? ALICE : BOB;
    await db.receipt.update({ where: { id }, data: { needsReimbursement: true, reimbursementFor: reimbursee.name, reimburseePersonId: reimbursee.id } });
    return id;
  }

  it.each(confirms.flatMap(([who, by, confirm]) => claimed.map(([what, change]) => [who, what, by, confirm, change] as const)))(
    "by %s is refused when the %s changed, and nothing is written",
    async (_who, _what, by, confirm, change) => {
      const id = await waitingFor(by);
      const shown = await shownNow(id);
      await db.$executeRaw(change(id));
      actAs(by);
      await expect(confirm(id, shown)).rejects.toMatchObject(CHANGED);
      expect(await db.receiptDetail.findUniqueOrThrow({ where: { id } })).toMatchObject({ stage: "submitter_review", reviewedAt: null });
      expect(await actions(id)).not.toContain("submitter_review_confirmed");
    },
  );

  it.each(confirms)("by %s is accepted when only the retailer and a part number changed", async (_who, by, confirm) => {
    const id = await waitingFor(by);
    const shown = await shownNow(id);
    await db.$executeRaw(detail(Prisma.sql`retailer = 'Acme Tools'`)(id));
    await db.$executeRaw(line(Prisma.sql`part_number = 'B-1'`)(id));
    actAs(by);
    await confirm(id, shown);
    expect(await actions(id)).toContain("submitter_review_confirmed");
  });

  it("is refused when the change commits while the confirmation waits for the row", async () => {
    const id = await waitingFor(BOB);
    const shown = await shownNow(id);
    actAs(BOB);
    const result = await racing([detail(Prisma.sql`receipt_total_cents = 4500`)(id)], () => receiptService.confirmAsReimbursee(id, shown));
    expect(result).toMatchObject({ status: "rejected", reason: CHANGED });
    expect(await stateOf(id)).toBe("submitter_review");
  });

  it("is refused when the request names no figures", async () => {
    const id = await waitingFor(BOB);
    actAs(BOB);
    await expect(receiptService.confirmAsReimbursee(id, undefined)).rejects.toMatchObject(CHANGED);
  });

  it("is refused once the expense exists, when the page still shows earlier figures", async () => {
    const id = await waitingFor(BOB);
    const earlier = await shownNow(id);
    await db.$executeRaw(detail(Prisma.sql`stage = 'receipt_finalized', receipt_total_cents = 4500`)(id));
    await db.receipt.update({ where: { id }, data: { pushedAt: new Date() } });
    const signed: string[] = [];
    const awaiting = async () => [{ receiptId: id, reimburseePersonId: BOB.id, changedFields: ["reimbursee"] }];
    const submitterConfirmations = { awaiting, awaitingFor: awaiting, confirmable: async (ids: string[]) => ids, confirm: async (receiptId: string) => signed.push(receiptId) > 0 };
    configure({ receiptSink: ports.receiptSink, reimbursees, submitterConfirmations });
    actAs(BOB);
    await expect(receiptService.confirmAsReimbursee(id, earlier)).rejects.toMatchObject(CHANGED);
    expect(signed).toEqual([]);
    await receiptService.confirmAsReimbursee(id, await shownNow(id));
    expect(signed).toEqual([id]);
  });
});

describeDb("two edits of one line", () => {
  it("the second reads the line after the first commits, so neither change is lost", async () => {
    const id = await receiptIn("validation_failed");
    const line = await db.receiptLineItem.findFirstOrThrow({ where: { receiptId: id } });
    await racing(
      [
        Prisma.sql`UPDATE receipt_details SET stage = stage WHERE id = ${id}`,
        Prisma.sql`UPDATE receipt_line_items SET description = 'Hex bolt' WHERE id = ${line.id}`,
      ],
      () => receiptService.editLine(id, "submitter", line.id, { quantity: 3 }),
    );
    expect(await db.receiptLineItem.findUniqueOrThrow({ where: { id: line.id } })).toMatchObject({ description: "Hex bolt", quantity: 3 });
  });
});

describeDb("an edit queued behind another reads the row under the lock", () => {
  const touch = (id: string) => Prisma.sql`UPDATE receipt_details SET stage = stage WHERE id = ${id}`;
  const audits = (id: string, action: string) => db.receiptAuditLog.findMany({ where: { receiptId: id, action }, orderBy: { id: "asc" } });

  it("two concurrent edits each audit the true prior value", async () => {
    const id = await receiptIn("validation_failed");
    const { taxCents } = await db.receiptDetail.findUniqueOrThrow({ where: { id } });
    await racing([touch(id)], () =>
      Promise.all([receiptService.edit(id, "submitter", { tax: 11 }), receiptService.edit(id, "submitter", { tax: 22 })]),
    );
    const trail = await audits(id, "field_edit");
    expect(trail).toHaveLength(2);
    expect(trail[0].valueBefore).toBe(String(taxCents));
    expect(trail[1].valueBefore).toBe(trail[0].valueAfter);
  });

  it("a finance edit voids a confirmation that committed while it waited", async () => {
    const id = await receiptIn("validation_failed");
    await db.receipt.update({ where: { id }, data: { needsReimbursement: true } });
    actAs(FINANCE);
    await racing([Prisma.sql`UPDATE receipt_details SET reviewed_at = now() WHERE id = ${id}`], () => receiptService.edit(id, "finance", { tax: 11 }));
    expect(await db.receiptDetail.findUniqueOrThrow({ where: { id } })).toMatchObject({ reviewedAt: null });
    expect(await actions(id)).toContain("submitter_confirmation_voided");
  });

  it("setReimbursement audits the value a held write committed", async () => {
    const id = await receiptIn("submitter_review");
    await racing([touch(id), Prisma.sql`UPDATE receipts SET needs_reimbursement = true WHERE id = ${id}`], () =>
      receiptService.setReimbursement(id, { needsReimbursement: false }),
    );
    expect((await audits(id, "reimbursement_updated"))[0].valueBefore).toBe("true");
  });

  it("setInKind audits the value a held write committed", async () => {
    const id = await receiptIn("submitter_review");
    await racing([touch(id), Prisma.sql`UPDATE receipts SET is_in_kind = true, donor_sync = 'pending' WHERE id = ${id}`], () =>
      receiptService.setInKind(id, { isInKind: false }),
    );
    expect((await audits(id, "in_kind_updated"))[0].valueBefore).toBe("true");
  });

  it("reimbursement and in-kind stay exclusive when each commits while the other waits", async () => {
    const reimbursed = await receiptIn("submitter_review");
    const toInKind = await racing([touch(reimbursed), Prisma.sql`UPDATE receipts SET needs_reimbursement = true WHERE id = ${reimbursed}`], () =>
      receiptService.setInKind(reimbursed, { isInKind: true, donor: { firstName: "Dana", lastName: "Donor", email: "dana@example.org" } }),
    );
    expect(toInKind).toMatchObject({ status: "rejected", reason: { status: 400 } });

    const inKind = await receiptIn("submitter_review");
    const toReimbursed = await racing([touch(inKind), Prisma.sql`UPDATE receipts SET is_in_kind = true WHERE id = ${inKind}`], () =>
      receiptService.setReimbursement(inKind, { needsReimbursement: true }),
    );
    expect(toReimbursed).toMatchObject({ status: "rejected", reason: { status: 400 } });
  });
});

describeDb("an edit racing the freeze", () => {
  const lineOf = async (id: string) => db.receiptLineItem.findFirstOrThrow({ where: { receiptId: id } });
  const snapshot = async (id: string) => ({
    detail: await db.receiptDetail.findUniqueOrThrow({ where: { id } }),
    receipt: await db.receipt.findUniqueOrThrow({ where: { id }, omit: { fileBlob: true } }),
    lines: await db.receiptLineItem.findMany({ where: { receiptId: id }, orderBy: { id: "asc" } }),
  });

  const cases: Array<[string, (id: string) => Prisma.Sql[], (id: string) => Promise<unknown>]> = [
    ["edit", () => [], (id) => receiptService.edit(id, "submitter", { tax: 1 })],
    ["addLine", () => [Prisma.sql`LOCK TABLE receipt_line_items IN SHARE MODE`], (id) => receiptService.addLine(id, "submitter", { description: "Washer", quantity: 1, unitPrice: 5 })],
    [
      "editLine",
      (id) => [Prisma.sql`UPDATE receipt_line_items SET description = description WHERE receipt_id = ${id}`],
      async (id) => receiptService.editLine(id, "submitter", (await lineOf(id)).id, { unitPrice: 1 }),
    ],
    [
      "deleteLine",
      (id) => [Prisma.sql`UPDATE receipt_line_items SET description = description WHERE receipt_id = ${id}`],
      async (id) => receiptService.deleteLine(id, "submitter", (await lineOf(id)).id),
    ],
    [
      "setReimbursement",
      (id) => [Prisma.sql`UPDATE receipts SET needs_reimbursement = needs_reimbursement WHERE id = ${id}`],
      (id) => receiptService.setReimbursement(id, { needsReimbursement: true }),
    ],
  ];

  const freezes = [
    ["confirm", "uploaded"],
    ["finalize", "receipt_finalized"],
  ] as const;
  const raced = cases.flatMap(([name, locks, action]) => freezes.map(([freeze, state]) => [name, freeze, state, locks, action] as const));

  it.each(raced)("%s read before a %s commits is refused and changes nothing", async (_name, _freeze, frozen, locks, action) => {
    const id = await receiptIn("submitter_review");
    await lineOf(id);
    const before = await snapshot(id);
    const result = await racing([setState(id, frozen), ...locks(id)], () => action(id));
    expect(result).toMatchObject({ status: "rejected", reason: { status: 400 } });
    const after = await snapshot(id);
    expect(after.lines).toEqual(before.lines);
    expect({ ...after.detail, stage: "submitter_review" }).toEqual(before.detail);
    expect(after.receipt).toEqual(before.receipt);
  });
});
