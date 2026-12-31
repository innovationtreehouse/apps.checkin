// Income books and matches every deposit. Donation hands each completed
// disbursement's deposit to income and re-sends any income does not know.
import { DisbursementPayloadV1 } from "./disbursement-payload";
import { sumCents } from "@checkin/money";
import { TEST_PREFIX } from "@checkin/quickbooks";
import { db } from "../db";
import type { DepositHandOverFailure, DonationDepositLine, DonationExpectedDeposit, IncomeDeposits } from "../contract";
import type { DisbursementEvent, Transaction } from "../generated/prisma/client";
import { recordEvent, type WorkflowEventType } from "../repositories/audit";
import { getIncomeDeposits } from "../runtime";

/** Disbursement ids per depositStatus read. */
const STATUS_BATCH = 200;

const DESCRIPTION = { donation: "Benevity donations", match: "Benevity matches" } as const;

/** Outside prod only a TEST_PREFIX disbursement is handed over; prod never hands one over. */
export const depositSendable = (deposits: IncomeDeposits, disbursementId: string) => disbursementId.startsWith(TEST_PREFIX) !== deposits.prod;

/** Marks a disbursement as told to finance, so a batch that never hands over is raised once. */
const RAISED_EVENT = "DEPOSIT_HANDOVER_RAISED" satisfies WorkflowEventType;

/** A deposit that can't be built; its reason goes to finance. */
type Refusal = { ok: false; reason: string };
const refused = (reason: string): Refusal => ({ ok: false, reason });

type PayoutItem = DisbursementPayloadV1["items"][number];
type PayoutGift = Pick<Transaction, "transactionId" | "budgetOwnerId" | "isOrganizationalLevel">;

/**
 * A finished batch's deposit lines: one per kind, account and bucket, each fee already netted into
 * its item. An organization-level gift has no bucket. Zero lines are kept. The first item with a
 * problem refuses the batch.
 */
export function depositLines(items: PayoutItem[], gifts: ReadonlyMap<string, PayoutGift>): { ok: true; lines: DonationDepositLine[] } | Refusal {
  const lines = new Map<string, DonationDepositLine>();
  for (const item of items) {
    const gift = gifts.get(item.transactionId);
    if (!gift) return refused(`gift ${item.transactionId} is not in the disbursement`);
    if (!gift.isOrganizationalLevel && gift.budgetOwnerId === null) return refused(`gift ${item.transactionId} has no owner`);
    if (item.type === "fees") {
      return refused("it was finished before fees came out of income, so its fees have no account to book to");
    }
    if (!item.accountId) {
      return refused("it was finished before its account rules named QuickBooks accounts, so the app can't tell which accounts it books to");
    }
    const budgetOwnerId = gift.isOrganizationalLevel ? null : gift.budgetOwnerId;
    const key = `${item.type}|${item.accountId}|${budgetOwnerId ?? ""}`;
    lines.set(key, {
      accountId: item.accountId,
      budgetOwnerId,
      amountCents: sumCents(lines.get(key)?.amountCents ?? 0, item.amountCents),
      description: DESCRIPTION[item.type],
    });
  }
  return { ok: true, lines: [...lines.values()] };
}

/** The deposit a completed disbursement should land as, without zero lines, or why it can't be built. */
export function depositOf(
  payload: DisbursementPayloadV1,
  gifts: PayoutGift[],
  disbursementId: string,
): { ok: true; deposit: DonationExpectedDeposit } | Refusal {
  if (!payload.disbursementDate) return refused("it has no disbursement date");
  const built = depositLines(payload.items, new Map(gifts.map((g) => [g.transactionId, g])));
  if (!built.ok) return built;
  const lines = built.lines.filter((l) => l.amountCents !== 0);
  const netCents = sumCents(...lines.map((l) => l.amountCents));
  if (netCents <= 0) return refused("it nets to zero or less, so no deposit is due");
  return {
    ok: true,
    deposit: { txnDate: payload.disbursementDate, netCents, bankRole: "BENEVITY_BANK", lines, memo: `Benevity disbursement ${disbursementId}` },
  };
}

/** depositOf for a stored disbursement. Throws when its payload does not parse. */
export async function expectedDeposit(e: Pick<DisbursementEvent, "orgId" | "disbursementId" | "payload">): Promise<ReturnType<typeof depositOf>> {
  const payload = DisbursementPayloadV1.parse(JSON.parse(e.payload));
  const gifts = await db.transaction.findMany({
    where: { orgId: e.orgId, disbursementId: e.disbursementId },
    select: { transactionId: true, budgetOwnerId: true, isOrganizationalLevel: true },
  });
  return depositOf(payload, gifts, e.disbursementId);
}

/**
 * Hand one disbursement's deposit to income, if it has completed. Called after the transaction
 * that may have completed it has committed, never inside it. Best effort: a failure is logged and
 * the re-send job hands it over later.
 */
export async function handOverDeposit(orgId: string, disbursementId: string): Promise<void> {
  const warn = (cause: unknown) =>
    console.warn(`[bulk-donation] handing disbursement ${disbursementId}'s deposit to income failed; the re-send job retries it`, cause);
  try {
    const deposits = getIncomeDeposits();
    if (!deposits || !depositSendable(deposits, disbursementId)) return;
    const e = await db.disbursementEvent.findFirst({ where: { orgId, disbursementId } });
    if (!e) return;
    const built = await expectedDeposit(e);
    if (!built.ok) return warn(built.reason);
    await deposits.expectDeposit(orgId, disbursementId, built.deposit);
  } catch (err) {
    warn(err);
  }
}

/** handOverDeposit for each disbursement a committed transaction may have completed. */
export async function handOverDeposits(orgId: string, disbursementIds: Iterable<string>): Promise<void> {
  for (const id of new Set(disbursementIds)) await handOverDeposit(orgId, id);
}

export type HandOverCounts = { acknowledged: number; sent: number; failed: number };

/** Tell finance once about each failure not already raised. The mark follows the alert, so an alert not sent is sent again next run. */
async function raiseFailures(deposits: IncomeDeposits, orgId: string, failures: DepositHandOverFailure[]): Promise<void> {
  if (failures.length === 0) return;
  const raised = await db.workflowEvent.findMany({
    where: { orgId, eventType: RAISED_EVENT, disbursementId: { in: failures.map((f) => f.disbursementId) } },
    select: { disbursementId: true },
  });
  const told = new Set(raised.map((r) => r.disbursementId));
  const fresh = failures.filter((f) => !told.has(f.disbursementId));
  if (fresh.length === 0) return;
  if (!(await deposits.handOverFailing(fresh))) return;
  for (const { disbursementId, reason } of fresh) {
    await recordEvent(db, { orgId, disbursementId, entityType: "disbursement", entityId: disbursementId, eventType: RAISED_EVENT, actorUsername: "system:deposit-handover", payload: { reason } });
  }
}

/**
 * The daily hand-over job: a re-send of every completed disbursement income has not acknowledged.
 * A repeat changes nothing in income. Each one has already failed at completion, so a failure here goes to finance.
 */
// ponytail: reads every completed disbursement each run; page by creation time if Benevity volume grows.
export async function runDonationDepositHandOver(orgId: string): Promise<HandOverCounts | "unbound"> {
  const deposits = getIncomeDeposits();
  if (!deposits) return "unbound";
  const counts: HandOverCounts = { acknowledged: 0, sent: 0, failed: 0 };
  const failures: DepositHandOverFailure[] = [];
  const fail = (disbursementId: string, reason: string, cause: unknown) => {
    counts.failed++;
    console.warn(`[bulk-donation] re-sending disbursement ${disbursementId}'s deposit to income failed`, cause);
    failures.push({ disbursementId, reason });
  };
  const events = (await db.disbursementEvent.findMany({ where: { orgId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).filter((e) =>
    depositSendable(deposits, e.disbursementId),
  );
  for (let i = 0; i < events.length; i += STATUS_BATCH) {
    const batch = events.slice(i, i + STATUS_BATCH);
    const known = await deposits.depositStatus(orgId, batch.map((e) => e.disbursementId));
    for (const e of batch) {
      if (known[e.disbursementId]) {
        counts.acknowledged++;
        continue;
      }
      try {
        const built = await expectedDeposit(e);
        if (!built.ok) {
          fail(e.disbursementId, built.reason, built.reason);
          continue;
        }
        await deposits.expectDeposit(orgId, e.disbursementId, built.deposit);
        counts.sent++;
      } catch (err) {
        fail(e.disbursementId, "income did not take it, and the daily job keeps trying", err);
      }
    }
  }
  await raiseFailures(deposits, orgId, failures);
  return counts;
}
