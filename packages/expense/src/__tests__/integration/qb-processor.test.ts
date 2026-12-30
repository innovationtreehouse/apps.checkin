/**
 * checkAndProcessExpense end to end.
 *
 * The catalog port is a stub (the only external dependency); the database, rule
 * matching, allocation, hold creation, sign-off hold and state transitions are all
 * real. Covers the happy path, both negative hold paths, idempotency, hold
 * resolution, the sign-off hold, and the failure→qb_error path.
 */
import { it, expect, vi, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { seedExpense, seedHold, seedLineItem, seedAccountMapping, signAllLines, bindPorts, principal, ORG } from "../helpers/seed";

const inv = vi.hoisted(() => ({
  listCategories: vi.fn(),
  listSubcategories: vi.fn(),
  lookupItems: vi.fn(),
  getItem: vi.fn(),
  getActiveItem: vi.fn(),
  getItemNames: vi.fn(),
}));

const engine = vi.hoisted(() => ({ real: undefined as undefined | typeof import("../../lib/workflow-engine").advanceWorkflowInTx }));
vi.mock("../../lib/workflow-engine", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/workflow-engine")>();
  engine.real = mod.advanceWorkflowInTx;
  return { ...mod, advanceWorkflowInTx: vi.fn(mod.advanceWorkflowInTx) };
});

import { checkAndProcessExpense, recoverStrandedQbExpenses } from "../../lib/expense-qb-processor";
import { advanceWorkflowInTx } from "../../lib/workflow-engine";
import { retryStuckItem, stuckItems } from "../../stuckItems";
import { resubmitHeldExpense, setHeldLineAccount } from "../../services/holdService";
import { finance as financeRoutes } from "../../routes";

/** Default catalog: one category/subcategory, every part resolves cleanly. */
function catalogResolvesAll(gtinByItemId: Record<number, string>) {
  inv.listCategories.mockResolvedValue([{ id: 1, name: "Hardware", letter: "H" }]);
  inv.listSubcategories.mockResolvedValue([{ id: 10, name: "Cables", number: 1, categoryId: 1 }]);
  inv.lookupItems.mockResolvedValue(
    Object.entries(gtinByItemId).map(([id, gtin13]) => ({
      index: Number(id),
      gtin13,
      conversionVersion: 1,
    })),
  );
  inv.getItem.mockImplementation(async (gtin13: string) =>
    Object.values(gtinByItemId).includes(gtin13)
      ? { gtin13, categoryId: 1, subcategoryId: 10 }
      : null,
  );
}

/** What the catalog client throws when its database cannot be reached. */
const catalogDown = () => Object.assign(new Error("Can't reach database server"), { code: "P1001" });

async function stateOf(id: string): Promise<string> {
  const row = await db.expense.findFirst({ where: { id } });
  return row!.state;
}
const holdsFor = (id: string) =>
  db.expenseHold.findMany({ where: { expenseId: id } });
const eventsFor = (id: string) =>
  db.expenseEvent.findMany({ where: { expenseId: id } });

beforeEach(() => {
  vi.clearAllMocks();
  bindPorts({ catalog: inv });
});

describeDb("checkAndProcessExpense — happy path", () => {
  it("emits a QB event, completes, and allocates tax to the penny", async () => {
    const id = await seedExpense({ state: "qb_pending", taxCents: 10, receiptTotalCents: 110 });
    await db.expenseReceiptReview.create({ data: { expenseId: id, taxReviewRequired: false, reasons: [] } });
    const li1 = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 75 });
    const li2 = await seedLineItem(id, { partNumber: "PN-2", totalPriceCents: 25 });
    catalogResolvesAll({ [li1]: "0000000000017", [li2]: "0000000000024" });
    await seedAccountMapping({ qbAccount: "4000" }); // wildcard rule

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_complete");

    const events = await eventsFor(id);
    expect(events).toHaveLength(1);
    const lis = await db.expenseLineItem.findMany({ where: { expenseId: id } });
    expect(lis.reduce((s, l) => s + (l.allocatedTaxCents ?? 0), 0)).toBe(10); // 10 cents conserved exactly
    expect(lis.find((l) => l.id === li1)!.allocatedTaxCents).toBe(8);
    expect(lis.find((l) => l.id === li2)!.allocatedTaxCents).toBe(2);
    expect(lis.map((l) => l.resolvedQbAccount)).toEqual(["4000", "4000"]);
  });
});

describeDb("checkAndProcessExpense — negative / hold paths", () => {
  it("creates a NO_MATCH hold and parks the expense on qb_on_hold when no rule matches", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    // No account mapping seeded → no rule matches.

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_on_hold");
    const holds = await holdsFor(id);
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ reason: "NO_MATCH", status: "PENDING", lineItemId: li });
    expect(await eventsFor(id)).toHaveLength(0);
  });

  it("holds a line for finance once the only rule matching it is deleted", async () => {
    const booked = await seedExpense({ state: "qb_pending" });
    const bookedLine = await seedLineItem(booked, { partNumber: "PN-1", totalPriceCents: 100 });
    const later = await seedExpense({ state: "qb_pending" });
    const laterLine = await seedLineItem(later, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [bookedLine]: "0000000000017", [laterLine]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" });
    await signAllLines(booked);
    await signAllLines(later);
    await checkAndProcessExpense(ORG, booked);
    expect(await stateOf(booked)).toBe("qb_complete");

    const rule = await db.accountMapping.findFirstOrThrow({ where: { orgId: ORG } });
    await financeRoutes.deleteAccountMapping({
      req: new Request("http://test/api/expense", { method: "DELETE" }),
      params: { id: String(rule.id) },
      principal: principal(500, { isFinance: true }),
    });
    await checkAndProcessExpense(ORG, later);

    expect(await stateOf(later)).toBe("qb_on_hold");
    expect(await holdsFor(later)).toMatchObject([{ reason: "NO_MATCH", status: "PENDING", lineItemId: laterLine }]);
    expect(await eventsFor(later)).toHaveLength(0);
  });

  it("a failed move to qb_on_hold rolls the holds back with it", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await signAllLines(id);
    vi.mocked(advanceWorkflowInTx).mockImplementation(async (tx, opts) => {
      if (opts.event === "holdsCreated") throw new Error("state write failed");
      return engine.real!(tx, opts);
    });

    try {
      await checkAndProcessExpense(ORG, id);
    } finally {
      vi.mocked(advanceWorkflowInTx).mockImplementation(engine.real!);
    }

    expect(await holdsFor(id)).toHaveLength(0);
    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "qb_error", qbLastError: "state write failed" });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_holds_created" } })).toBe(0);
  });

  it("a second run of a held expense creates no new holds and no second move", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await signAllLines(id);

    await checkAndProcessExpense(ORG, id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_on_hold");
    expect(await holdsFor(id)).toHaveLength(1);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_holds_created" } })).toBe(1);
  });

  it("creates a NO_PART_NUMBER hold for an unmapped manual line item", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: null, totalPriceCents: 50 });
    catalogResolvesAll({}); // nothing to look up

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_on_hold");
    const holds = await holdsFor(id);
    expect(holds[0]).toMatchObject({ reason: "NO_PART_NUMBER", status: "PENDING", lineItemId: li });
  });

  it("resolves a manual line item via its manualQbAccount without a hold", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    await seedLineItem(id, { partNumber: null, manualQbAccount: "5000", totalPriceCents: 50 });
    catalogResolvesAll({});

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_complete");
    expect(await holdsFor(id)).toHaveLength(0);
  });
});

describeDb("checkAndProcessExpense — capital lines", () => {
  it("holds a capital line as NO_MATCH when only unmarked rules cover it, with isCapital in the hold's context", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100, isCapital: true });
    catalogResolvesAll({ [li]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" });

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_on_hold");
    const holds = await holdsFor(id);
    expect(holds).toMatchObject([{ reason: "NO_MATCH", status: "PENDING", lineItemId: li }]);
    expect(JSON.parse(holds[0].matchedRows)).toEqual([expect.objectContaining({ _lookupContext: expect.objectContaining({ isCapital: true }) })]);
    expect(await eventsFor(id)).toHaveLength(0);
  });

  it("books a capital line to the rule marked capital and an ordinary line to the unmarked rule", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const capital = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100, isCapital: true });
    const ordinary = await seedLineItem(id, { partNumber: "PN-2", totalPriceCents: 50 });
    catalogResolvesAll({ [capital]: "0000000000017", [ordinary]: "0000000000024" });
    await seedAccountMapping({ qbAccount: "4000" });
    await seedAccountMapping({ isCapital: true, qbAccount: "1500" });

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_complete");
    const lis = await db.expenseLineItem.findMany({ where: { expenseId: id } });
    expect(lis.find((l) => l.id === capital)!.resolvedQbAccount).toBe("1500");
    expect(lis.find((l) => l.id === ordinary)!.resolvedQbAccount).toBe("4000");
  });
});

describeDb("checkAndProcessExpense — non-inventory lines", () => {
  it("holds a part-numbered non-inventory line as NON_INVENTORY without a catalog lookup", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PZ-LG", nonInventory: true, totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" }); // a wildcard rule it must not take

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_on_hold");
    expect(await holdsFor(id)).toMatchObject([{ reason: "NON_INVENTORY", status: "PENDING", lineItemId: li }]);
    expect(inv.lookupItems).not.toHaveBeenCalled();
  });

  it("finance sets the account and resubmits: the hold clears and the line books to that account", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PZ-LG", nonInventory: true, totalPriceCents: 100 });
    catalogResolvesAll({});
    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);
    expect(await stateOf(id)).toBe("qb_on_hold");

    const finance = principal(500, { isFinance: true });
    await setHeldLineAccount(finance, id, li, "6100");
    await resubmitHeldExpense(finance, id);

    expect(await stateOf(id)).toBe("qb_complete");
    expect((await holdsFor(id)).map((h) => h.status)).not.toContain("PENDING");
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: li } })).resolvedQbAccount).toBe("6100");
    expect(inv.lookupItems).not.toHaveBeenCalled();
  });
});

describeDb("checkAndProcessExpense — finance's account set during processing", () => {
  it("books the account finance set after the lines were read, before the lock", async () => {
    const finance = principal(500, { isFinance: true });
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: 200 });
    const manual = await seedLineItem(id, { manualQbAccount: "6100", totalPriceCents: 100 });
    const part = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    await seedHold(id, manual);
    catalogResolvesAll({ [part]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" });
    await signAllLines(id);
    const lookup = inv.lookupItems.getMockImplementation()!;
    inv.lookupItems.mockImplementationOnce(async (...args: unknown[]) => {
      await setHeldLineAccount(finance, id, manual, "6200");
      return lookup(...args);
    });

    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_complete");
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: manual } })).resolvedQbAccount).toBe("6200");
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: part } })).resolvedQbAccount).toBe("4000");
  });
});

describeDb("checkAndProcessExpense — finance's account on a line that isn't held", () => {
  it("refuses an account on a line still being mapped, and processing books the rule's account", async () => {
    const finance = principal(500, { isFinance: true });
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" });
    await signAllLines(id);
    const lookup = inv.lookupItems.getMockImplementation()!;
    let refusal: unknown;
    inv.lookupItems.mockImplementationOnce(async (...args: unknown[]) => {
      refusal = await setHeldLineAccount(finance, id, li, "6200").catch((e: unknown) => e);
      return lookup(...args);
    });

    await checkAndProcessExpense(ORG, id);

    expect(refusal).toMatchObject({ status: 409, message: expect.stringContaining("isn't held") });
    expect(await db.expenseLineItem.findUniqueOrThrow({ where: { id: li } })).toMatchObject({ manualQbAccount: null, resolvedQbAccount: "4000" });
  });
});

describeDb("checkAndProcessExpense — finance's account on every hold reason", () => {
  const finance = principal(500, { isFinance: true });

  async function holdThenSetAccount(id: string, li: number, reason: string) {
    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);
    expect(await holdsFor(id)).toMatchObject([{ reason, status: "PENDING", lineItemId: li }]);
    await setHeldLineAccount(finance, id, li, "6100");
    await resubmitHeldExpense(finance, id);
    expect(await stateOf(id)).toBe("qb_complete");
    expect((await holdsFor(id)).map((h) => h.status)).toEqual(["RESOLVED"]);
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: li } })).resolvedQbAccount).toBe("6100");
  }

  it("books a NO_MATCH line to the account finance set", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await holdThenSetAccount(id, li, "NO_MATCH");
  });

  it("books a MULTIPLE_MATCHES line to the account finance set", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" });
    await seedAccountMapping({ category: "Hardware", qbAccount: "4100" });
    await holdThenSetAccount(id, li, "MULTIPLE_MATCHES");
  });

  it("books a NO_PART_NUMBER line to the account finance set", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: null, totalPriceCents: 100 });
    catalogResolvesAll({});
    await holdThenSetAccount(id, li, "NO_PART_NUMBER");
  });

  it("books a NON_INVENTORY line to the account finance set", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PZ-LG", nonInventory: true, totalPriceCents: 100 });
    catalogResolvesAll({});
    await holdThenSetAccount(id, li, "NON_INVENTORY");
  });

  it("keeps finance's account when a matching rule is added before resubmit", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);
    await setHeldLineAccount(finance, id, li, "6100");
    await seedAccountMapping({ qbAccount: "4000" });

    await resubmitHeldExpense(finance, id);

    expect(await stateOf(id)).toBe("qb_complete");
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: li } })).resolvedQbAccount).toBe("6100");
  });
  it("books a held line by a rule finance adds, resubmitted with no account set by hand", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);
    expect(await holdsFor(id)).toMatchObject([{ reason: "NO_MATCH", status: "PENDING", lineItemId: li }]);
    await seedAccountMapping({ qbAccount: "4000" });

    await resubmitHeldExpense(finance, id);

    expect(await stateOf(id)).toBe("qb_complete");
    expect((await holdsFor(id)).map((h) => h.status)).toEqual(["RESOLVED"]);
    expect(await db.expenseLineItem.findUniqueOrThrow({ where: { id: li } })).toMatchObject({ manualQbAccount: null, resolvedQbAccount: "4000" });
  });

  it("holds the line again when a resubmit finds no rule and no account set by hand", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    catalogResolvesAll({ [li]: "0000000000017" });
    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    await resubmitHeldExpense(finance, id);

    expect(await stateOf(id)).toBe("qb_on_hold");
    expect(await holdsFor(id)).toContainEqual(expect.objectContaining({ reason: "NO_MATCH", status: "PENDING", lineItemId: li }));
  });
});

describeDb("checkAndProcessExpense — idempotency & resolution", () => {
  it("is a no-op when a QB event already exists for the expense", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    await db.expenseEvent.create({ data: { orgId: ORG, expenseId: id } });

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(inv.lookupItems).not.toHaveBeenCalled();
    expect(await eventsFor(id)).toHaveLength(1); // unchanged
  });

  it("resolves pending holds and completes when re-run from qb_on_hold with a valid rule", async () => {
    const id = await seedExpense({ state: "qb_on_hold" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    await db.expenseHold.create({
      data: { orgId: ORG, expenseId: id, lineItemId: li, reason: "NO_MATCH", matchedRows: "[]", status: "PENDING" },
    });
    catalogResolvesAll({ [li]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" });

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_complete");
    const holds = await holdsFor(id);
    expect(holds.every((h) => h.status === "RESOLVED")).toBe(true);
  });

  it("two concurrent drains of a qb_on_hold expense complete it once; the loser is not a QB failure", async () => {
    const id = await seedExpense({ state: "qb_on_hold" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    await db.expenseHold.create({
      data: { orgId: ORG, expenseId: id, lineItemId: li, reason: "NO_MATCH", matchedRows: "[]", status: "PENDING" },
    });
    catalogResolvesAll({ [li]: "0000000000017" });
    await seedAccountMapping({ qbAccount: "4000" });
    await signAllLines(id);

    await Promise.all([checkAndProcessExpense(ORG, id), checkAndProcessExpense(ORG, id)]);

    expect(await stateOf(id)).toBe("qb_complete");
    expect(await eventsFor(id)).toHaveLength(1);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_processing_failed" } })).toBe(0);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_holds_resolved" } })).toBe(1);
  });
});

describeDb("checkAndProcessExpense — failure path", () => {
  it("moves to qb_error, stuck with its error and first failure time, when processing throws", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    inv.listCategories.mockRejectedValue(new Error("catalog down"));
    inv.listSubcategories.mockResolvedValue([]);
    inv.lookupItems.mockResolvedValue([]);

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "qb_error", qbFirstFailedAt: expect.any(Date), qbLastError: "catalog down" });
    const audit = await db.expenseAuditLog.findMany({
      where: { expenseId: id, action: "qb_processing_failed" },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ valueBefore: "qb_pending", valueAfter: "qb_error" });
  });

  it("a catalog outage mid-lookup is a failure like any other, with no hold and no partial snapshot", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const first = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    const second = await seedLineItem(id, { partNumber: "PN-2", totalPriceCents: 100 });
    inv.lookupItems.mockRejectedValue(catalogDown());
    await signAllLines(id);

    catalogResolvesAll({ [first]: "0000000000017", [second]: "0000000000024" });
    inv.getItem.mockResolvedValueOnce({ gtin13: "0000000000017", categoryId: 1, subcategoryId: 10 }).mockRejectedValue(catalogDown());
    await checkAndProcessExpense(ORG, id);

    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "qb_error", qbFirstFailedAt: expect.any(Date) });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_processing_failed" } })).toBe(1);
    expect(await holdsFor(id)).toHaveLength(0);
    const lines = await db.expenseLineItem.findMany({ where: { expenseId: id }, select: { signedGtin13: true } });
    expect(lines.map((l) => l.signedGtin13)).toEqual([null, null]);
  });

  it("the daily recovery leaves a qb_error expense stuck; a retry books it and clears the failure", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    await seedAccountMapping({ qbAccount: "4000" });
    await signAllLines(id);
    catalogResolvesAll({ [li]: "0000000000017" });
    inv.lookupItems.mockRejectedValueOnce(catalogDown());
    await checkAndProcessExpense(ORG, id);

    expect(await recoverStrandedQbExpenses()).toEqual({ checked: 0, failed: 0 });
    expect(await stateOf(id)).toBe("qb_error");

    await retryStuckItem({ id, step: "QuickBooks processing" }, { userId: 500 });

    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "qb_complete", qbFirstFailedAt: null, qbLastError: null });
    expect(await eventsFor(id)).toHaveLength(1);
  });

  it("a retry that fails again keeps the first failure time", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    await signAllLines(id);
    catalogResolvesAll({});
    inv.lookupItems.mockRejectedValue(catalogDown());
    await checkAndProcessExpense(ORG, id);
    const { qbFirstFailedAt } = await db.expense.findUniqueOrThrow({ where: { id } });

    await new Promise((r) => setTimeout(r, 5));
    await expect(retryStuckItem({ id, step: "QuickBooks processing" }, { userId: 500 })).rejects.toMatchObject({ status: 409, message: "Retried, and it failed again; the item's page shows why" });

    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "qb_error", qbFirstFailedAt });
    expect(await stuckItems()).toEqual([{ id, step: "QuickBooks processing", href: `/expense/expenses/${id}`, failedAt: qbFirstFailedAt }]);
  });

  it("finance's resubmit answers an error and keeps the first failure time when it fails again, then moves on once the catalog reads", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: "PN-1", totalPriceCents: 100 });
    await seedAccountMapping({ qbAccount: "4000" });
    await signAllLines(id);
    catalogResolvesAll({ [li]: "0000000000017" });
    inv.lookupItems.mockRejectedValueOnce(catalogDown()).mockRejectedValueOnce(catalogDown());
    await checkAndProcessExpense(ORG, id);
    const { qbFirstFailedAt } = await db.expense.findUniqueOrThrow({ where: { id } });
    const finance = principal(500, { isFinance: true });

    await new Promise((r) => setTimeout(r, 5));
    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 409, message: "Retried, and it failed again; the item's page shows why" });
    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "qb_error", qbFirstFailedAt });

    await resubmitHeldExpense(finance, id);
    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "qb_complete", qbFirstFailedAt: null, qbLastError: null });
  });

  it("ignores an expense that is not in a QB-processable state", async () => {
    const id = await seedExpense({ state: "owner_approval" });

    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("owner_approval");
    expect(inv.lookupItems).not.toHaveBeenCalled();
  });
});

describeDb("checkAndProcessExpense — sign-off hold", () => {
  it("emits nothing while a line has an unfilled seat", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    await seedLineItem(id, { partNumber: null, manualQbAccount: "5000", totalPriceCents: 50 });

    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_pending");
    expect(await eventsFor(id)).toHaveLength(0);
  });

  it("lands a backfilled expense on qb_skipped without seats", async () => {
    const id = await seedExpense({ state: "qb_pending", backfill: true });
    await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });

    await checkAndProcessExpense(ORG, id);

    expect(await stateOf(id)).toBe("qb_skipped");
    expect(await eventsFor(id)).toHaveLength(0);
  });
});

describeDb("recoverStrandedQbExpenses", () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

  /** A signed qb_pending expense with no outbox row: the crash case the sweep exists for. */
  async function stranded(submittedAt = new Date()) {
    const id = await seedExpense({ state: "qb_pending", submittedAt });
    await seedLineItem(id, { partNumber: null, manualQbAccount: "4000", totalPriceCents: 100 });
    await signAllLines(id);
    return id;
  }

  /** A qb_pending expense held on each hold the outbox names: an unsigned line, an unknown reimbursee, tax waiting on finance. */
  async function heldOnEachHold(submittedAt = new Date()) {
    const unsigned = await seedExpense({ state: "qb_pending", submittedAt });
    await seedLineItem(unsigned, { partNumber: null, manualQbAccount: "4000", totalPriceCents: 100 });

    const noReimbursee = await seedExpense({ state: "qb_pending", needsReimbursement: true, submittedAt });
    await seedLineItem(noReimbursee, { partNumber: null, manualQbAccount: "4000", totalPriceCents: 100 });

    const taxWaits = await seedExpense({ state: "qb_pending", taxCents: 50, receiptTotalCents: 150, submittedAt });
    await db.expenseReceiptReview.create({ data: { expenseId: taxWaits, taxReviewRequired: true, reasons: [] } });
    await seedLineItem(taxWaits, { partNumber: null, manualQbAccount: "4000", totalPriceCents: 100 });
    await signAllLines(taxWaits);

    return [unsigned, noReimbursee, taxWaits];
  }

  it("recovers a stranded expense behind more than a full batch of older held ones", async () => {
    const held: string[] = [];
    for (let i = 0; i < 17; i++) held.push(...(await heldOnEachHold(minutesAgo(100 - i))));
    const id = await stranded();

    expect(await recoverStrandedQbExpenses()).toEqual({ checked: 1, failed: 0 });

    expect(await stateOf(id)).toBe("qb_complete");
    expect(await eventsFor(id)).toHaveLength(1);
    expect(await db.expense.count({ where: { id: { in: held }, state: "qb_pending" } })).toBe(held.length);
  });

  it("leaves an expense held on any hold out of the sweep", async () => {
    const held = await heldOnEachHold();

    expect(await recoverStrandedQbExpenses()).toEqual({ checked: 0, failed: 0 });

    for (const id of held) {
      expect(await stateOf(id)).toBe("qb_pending");
      expect(await eventsFor(id)).toHaveLength(0);
    }
  });

  it("recovers stranded expenses oldest first up to the limit, including an unsigned backfill", async () => {
    const older = await stranded(minutesAgo(3));
    const backfill = await seedExpense({ state: "qb_pending", backfill: true, submittedAt: minutesAgo(2) });
    await seedLineItem(backfill, { partNumber: null, manualQbAccount: "4000" });
    const newest = await stranded(minutesAgo(1));

    expect(await recoverStrandedQbExpenses(2)).toEqual({ checked: 2, failed: 0 });

    expect(await stateOf(older)).toBe("qb_complete");
    expect(await stateOf(backfill)).toBe("qb_skipped");
    expect(await stateOf(newest)).toBe("qb_pending");
  });
});
