import { randomUUID } from "node:crypto";
import { db } from "../../db";
import { stateColumns, unsealed } from "./db";
import type { LineItemOwnerApprovalStatus } from "../../generated/prisma/enums";
import { configureExpense } from "../../runtime";
import { inertSignoffDirectory, type ExpensePrincipal, type Outbound, type OwnerDirectory, type SignoffDirectory } from "../../contract";

export const ORG = "org-1";

/** Live buckets 7, 100, 101 and 200, and archived bucket 999: the buckets tests assign lines to. Bucket N's Class is "9N". */
export const TEST_BUCKETS: OwnerDirectory = {
  list: async () => [
    ...[7, 100, 101, 200].map((id) => ({ id, name: `bucket-${id}`, archivedAt: null, quickBooksClassId: `9${id}` })),
    { id: 999, name: "bucket-999", archivedAt: new Date("2026-01-01"), quickBooksClassId: "9999" },
  ],
};

/** Inert, except that every id names itself: a test's people exist unless its directory says otherwise. */
export const selfNamingDirectory: SignoffDirectory = { ...inertSignoffDirectory, liveIds: async (ids) => new Map(ids.map((id) => [id, id])) };

/** A gateway that passes rows through unstripped; checkin-app's tests run the real one's tiers. */
export const passthroughOutbound: Outbound = (_surface, bag, send) => send(bag);

export async function seedOrgSettings(opts?: {
  orgId?: string;
  capitalReviewEnabled?: boolean;
  capitalTotalThresholdCents?: number | null;
  capitalLineItemThresholdCents?: number | null;
}): Promise<void> {
  await db.expenseOrgSettings.create({
    data: {
      orgId: opts?.orgId ?? ORG,
      capitalReviewEnabled: opts?.capitalReviewEnabled ?? true,
      capitalTotalThresholdCents: opts?.capitalTotalThresholdCents === undefined ? 5000 : opts.capitalTotalThresholdCents,
      capitalLineItemThresholdCents: opts?.capitalLineItemThresholdCents === undefined ? 2500 : opts.capitalLineItemThresholdCents,
    },
  });
}

export async function seedExpense(opts?: {
  id?: string;
  orgId?: string;
  state?: string;
  taxCents?: number;
  shippingCents?: number;
  discountCents?: number;
  receiptTotalCents?: number;
  vendorName?: string;
  submitterId?: number;
  needsReimbursement?: boolean;
  backfill?: boolean;
  reimburseePersonId?: number;
  submittedAt?: Date;
  /** Makes the expense one on a signed note, with this reason for having no receipt. */
  noteInLieuReason?: string;
}): Promise<string> {
  const id = opts?.id ?? randomUUID();
  await unsealed().expense.create({
    data: {
      id,
      orgId: opts?.orgId ?? ORG,
      submitterId: opts?.submitterId ?? 1,
      needsReimbursement: opts?.needsReimbursement ?? false,
      backfill: opts?.backfill ?? false,
      reimburseePersonId: opts?.reimburseePersonId ?? null,
      vendorName: opts?.vendorName ?? "Acme",
      currency: "USD",
      taxCents: opts?.taxCents ?? 0,
      shippingCents: opts?.shippingCents ?? 0,
      discountCents: opts?.discountCents ?? 0,
      receiptTotalCents: opts?.receiptTotalCents ?? 100,
      submittedAt: opts?.submittedAt ?? new Date(),
      noteInLieuOfReceipt: opts?.noteInLieuReason !== undefined,
      noteInLieuReason: opts?.noteInLieuReason ?? null,
      ...stateColumns(opts?.state ?? "pending"),
    },
  });
  return id;
}

export async function seedLineItem(
  expenseId: string,
  opts?: {
    description?: string;
    partNumber?: string | null;
    gtin13?: string | null;
    quantity?: number;
    unitPriceCents?: number;
    totalPriceCents?: number;
    isCapital?: boolean;
    isDelayed?: boolean;
    manualQbAccount?: string | null;
    nonInventory?: boolean;
  },
): Promise<number> {
  const row = await db.expenseLineItem.create({
    data: {
      expenseId,
      receiptLineItemId: 1,
      lineNumber: 1,
      description: opts?.description ?? "Widget",
      partNumber: opts?.partNumber ?? null,
      gtin13: opts?.gtin13 ?? null,
      quantity: opts?.quantity ?? 1,
      unitPriceCents: opts?.unitPriceCents ?? 100,
      totalPriceCents: opts?.totalPriceCents ?? 100,
      isCapital: opts?.isCapital ?? false,
      isDelayed: opts?.isDelayed ?? false,
      manualQbAccount: opts?.manualQbAccount ?? null,
      nonInventory: opts?.nonInventory ?? false,
    },
  });
  return row.id;
}

export async function seedApproval(
  expenseId: string,
  lineItemId: number,
  opts?: { budgetOwnerId?: number | null; status?: LineItemOwnerApprovalStatus; decidedByUserId?: number },
): Promise<number> {
  const row = await db.lineItemOwnerApproval.create({
    data: {
      expenseId,
      lineItemId,
      budgetOwnerId: opts?.budgetOwnerId ?? null,
      status: opts?.status ?? "pending",
      decidedByUserId: opts?.decidedByUserId ?? null,
    },
  });
  return row.id;
}

/** A PENDING account hold on a line. */
export async function seedHold(expenseId: string, lineItemId: number, reason = "NO_MATCH"): Promise<void> {
  await db.expenseHold.create({ data: { orgId: ORG, expenseId, lineItemId, reason, matchedRows: "[]" } });
}

export async function seedAccountMapping(opts: {
  orgId?: string;
  category?: string;
  subcategory?: string;
  partNumber?: string;
  isDelayed?: boolean | null;
  isCapital?: boolean | null;
  qbAccount: string;
}): Promise<void> {
  await db.accountMapping.create({
    data: {
      orgId: opts.orgId ?? ORG,
      category: opts.category ?? "*",
      subcategory: opts.subcategory ?? "*",
      partNumber: opts.partNumber ?? "*",
      isDelayed: opts.isDelayed ?? null,
      isCapital: opts.isCapital ?? null,
      qbAccount: opts.qbAccount,
    },
  });
}

export async function seedPartOwner(opts: {
  orgId?: string;
  gtin13: string;
  budgetOwnerId: number;
}): Promise<void> {
  await db.partOwnerMap.create({
    data: {
      orgId: opts.orgId ?? ORG,
      gtin13: opts.gtin13,
      budgetOwnerId: opts.budgetOwnerId,
    },
  });
}

/**
 * Fills the submitter and Treasurer seats on every line of an expense with distinct people and
 * records a Board authorization, so the expense is postable whatever its size once its lines
 * are approved. A reimbursement also takes the Board seat, which it needs whenever the directory
 * does not know its reimbursee as a member (the inert one knows nobody).
 */
/** The submitter seat, as the person reimbursed signs it by confirming the receipt. */
export async function seedSubmitterSeat(lineItemId: number, signerUserId: number): Promise<void> {
  const { expenseId } = await db.expenseLineItem.findUniqueOrThrow({ where: { id: lineItemId }, select: { expenseId: true } });
  await db.expenseLineSignoff.create({ data: { expenseId, lineItemId, seat: "SUBMITTER", signerUserId } });
}

export async function signAllLines(expenseId: string): Promise<void> {
  const { needsReimbursement } = await db.expense.update({ where: { id: expenseId }, data: { boardAuthorization: "test: authorized" } });
  const lines = await db.expenseLineItem.findMany({ where: { expenseId }, select: { id: true } });
  const seats = needsReimbursement ? (["SUBMITTER", "TREASURER", "BOARD"] as const) : (["SUBMITTER", "TREASURER"] as const);
  for (const { id } of lines) {
    await db.expenseLineSignoff.createMany({
      data: seats.map((seat, i) => ({
        expenseId, lineItemId: id, seat, signerUserId: 9000 + i,
      })),
    });
  }
}

export function principal(id: number, roles: { isFinance?: boolean; isBoard?: boolean } = {}): ExpensePrincipal {
  return { id, name: `person-${id}`, isFinance: roles.isFinance ?? false, isBoard: roles.isBoard ?? false };
}

/** QuickBooks' account list as the integration tiers see it: each account id they save, typed Expense. */
const STAND_IN_ACCOUNTS = ["4000", "4100", "5000", "5100", "5200", "60", "6000", "6100", "62", "6200"].map((id) => ({ id, name: `Account ${id}`, accountType: "Expense", active: true }));
const standInAccounts = async () => STAND_IN_ACCOUNTS;

/** Rebinds the runtime with test ports (org stays ORG); QuickBooks' account list is the stand-in unless a test binds one. */
export function bindPorts(ports: Omit<Parameters<typeof configureExpense>[0], "org">): void {
  configureExpense({
    org: async () => ({ id: ORG, name: "Org One" }), budgetOwners: TEST_BUCKETS, outbound: passthroughOutbound, signoff: selfNamingDirectory,
    ...ports,
    quickbooks: { accounts: standInAccounts, ...ports.quickbooks },
  });
}

/**
 * A directory from plain lists; bucket 100+ is program-level with the given approvers, whose
 * owner is `owners[bucket]`; each `households` entry is one household.
 */
export function directory(d: {
  approvers?: Record<number, number[]>;
  owners?: Record<number, number>;
  orgLevel?: number[];
  finance?: number[];
  board?: number[];
  households?: number[][];
  nonMembers?: number[];
  /** People with an account to sign in with; everyone else has none. */
  withAccount?: number[];
  minors?: number[];
  unknownPeople?: number[];
  /** Merged-away person id → the survivor it resolves to. */
  merged?: Record<number, number>;
  /** Collects the names of non-members added; each gets the id 900 + its index. */
  added?: string[];
  /** Collects who added each non-member, in the order of `added`. */
  addedBy?: number[];
  /** Adults the name search finds, whatever the query. */
  adults?: Array<{ personId: number; name: string }>;
  /** Those of `adults` with no age on file, as the whole-name match answers them. */
  ageUnknown?: number[];
}): SignoffDirectory {
  const households = d.households ?? [];
  // A merged-away person stays in their household, but householdOf, like checkin's, returns only live members.
  const live = (ids: number[]) => ids.filter((id) => d.merged?.[id] === undefined);
  return {
    bucketApprovers: async (b) => ({ orgLevel: (d.orgLevel ?? []).includes(b), approvers: d.approvers?.[b] ?? [], owner: d.owners?.[b] ?? null }),
    bucketsApprovedBy: async (p) => Object.entries(d.approvers ?? {}).filter(([, a]) => a.includes(p)).map(([b]) => Number(b)),
    financeHolders: async () => d.finance ?? [],
    boardMembers: async () => d.board ?? [],
    householdOf: async (ids) => live(households.filter((h) => h.some((id) => ids.includes(id))).flat()),
    householdsOf: async (ids) => new Map(ids.map((id) => [id, live(households.filter((h) => h.includes(id)).flat())])),
    householdIds: async (id) => households.filter((h) => h.includes(id)).flat(),
    personExists: async (id) => !(d.unknownPeople ?? []).includes(id) && d.merged?.[id] === undefined,
    liveIds: async (ids) => new Map(ids.map((id) => [id, d.merged?.[id] ?? ((d.unknownPeople ?? []).includes(id) ? null : id)])),
    storedIdsOf: async (id) => [id, ...Object.entries(d.merged ?? {}).filter(([, to]) => to === id).map(([from]) => Number(from))],
    isOrgMember: async (id) => !(d.nonMembers ?? []).includes(id),
    withoutAccount: async (ids) => ids.filter((id) => !(d.withAccount ?? []).includes(id)),
    isAdult: async (id) => !(d.minors ?? []).includes(id),
    searchAdults: async (_query, limit) => (d.adults ?? []).slice(0, limit),
    possibleAdultsNamed: async (name) =>
      (d.adults ?? [])
        .filter((p) => p.name.toLowerCase() === name.trim().toLowerCase() && !(d.minors ?? []).includes(p.personId))
        .map((p) => ({ ...p, isAdult: !(d.ageUnknown ?? []).includes(p.personId) })),
    addNonMemberAdult: async (name, actorId) => {
      if (!d.added) throw new Error("this directory adds nobody");
      d.addedBy?.push(actorId);
      return 900 + d.added.push(name) - 1;
    },
  };
}

/** A catalog where every listed line resolves to Hardware/Cables. */
export function catalogResolving(gtinByItemId: Record<number, string>) {
  return {
    listCategories: async () => [{ id: 1, name: "Hardware", letter: "H" }],
    listSubcategories: async () => [{ id: 10, name: "Cables", number: 1, categoryId: 1 }],
    lookupItems: async () => Object.entries(gtinByItemId).map(([id, gtin13]) => ({ index: Number(id), gtin13, conversionVersion: 1 })),
    getItem: async (gtin13: string) =>
      Object.values(gtinByItemId).includes(gtin13) ? { gtin13, categoryId: 1, subcategoryId: 10 } : null,
    getActiveItem: async (gtin13: string) => (Object.values(gtinByItemId).includes(gtin13) ? { gtin13, name: "Part" } : null),
    getItemNames: async () => [],
  };
}
