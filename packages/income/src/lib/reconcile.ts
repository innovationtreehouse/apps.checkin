import { STALE_CLAIM_MS, findMatch, qbKey, type MatchCandidate } from "@checkin/quickbooks";
import { db } from "../db";
import type { PayoutReconciliation } from "../generated/prisma/client";
import { PayoutReconciliationStatus } from "../generated/prisma/enums";
import type { MirrorPayout, PayoutMirror, QbDeposit } from "../contract";
import { getIncomeConfig, isoDay, orgDay } from "../runtime";
import { recordAudit, type IncomeAuditAction, type TxClient } from "./audit";
import { RECON_KIND, awaitsDeposit, judgePayout, type PayoutFact } from "./rules/reconciliation";
import { depositsIn, type DayRange } from "./qb-deposits";
import { readIncomeSettings } from "../services/settingsService";
import { BANK_ROLE, BENEVITY_MATCH_WINDOW_DAYS, DEPOSIT_SOURCE, isBenevity, roleAccounts, rowKey } from "./sources";

export {
  ATTEMPTED_MATCH_NOTE,
  ATTEMPTED_NET_NOTE,
  RECON_KIND,
  RECON_ORIGIN,
  RECON_RESOLUTION,
  nextNote,
  strayEntryOf,
  type PayoutFact,
  type ReconKind,
} from "./rules/reconciliation";

/** Statuses whose row holds a decision a later change to the payout or deposit must reopen. */
export const SETTLED_STATUSES: PayoutReconciliationStatus[] = [PayoutReconciliationStatus.MATCHED, PayoutReconciliationStatus.POSTED, PayoutReconciliationStatus.RESOLVED];

export const DEFAULT_WINDOW_DAYS = 7;
/** Whether a post holds this payout right now. */
export function isClaimed(row: Pick<PayoutReconciliation, "postClaimedAt">, now: number = Date.now()): boolean {
  return row.postClaimedAt !== null && now - row.postClaimedAt.getTime() <= STALE_CLAIM_MS;
}

/** Every app entry a note's stray-entry warnings name. */
function strayEntriesOf(note: string | null): string[] {
  return [...(note ?? "").matchAll(/app entry (\S+) (?:may need voiding|is not linked)/g)].map((m) => m[1]);
}

/** How a finance action's audit names a stray app entry it answered, under `answeredEntries`. */
export const answeredEntryRef = (entryId: string) => `Deposit:${entryId}`;

/** When each source's posting switched on for the org; null while that source is off. */
export type SwitchOn = { shopify: Date | null; benevity: Date | null };

export async function postingOnAt(orgId: string): Promise<SwitchOn> {
  const s = await db.incomeOrgSettings.findUnique({ where: { orgId }, select: { qbPostingOnAt: true, benevityQbPostingOnAt: true } });
  return { shopify: s?.qbPostingOnAt ?? null, benevity: s?.benevityQbPostingOnAt ?? null };
}

/** One source's switch-on stamp. */
export const stampOf = (on: SwitchOn, source: string): Date | null => (source === DEPOSIT_SOURCE.BENEVITY ? on.benevity : on.shopify);
export const DEFAULT_DATE_GRACE_DAYS = 2;

export type ReconcileResult =
  | { status: "unbound" }
  | { status: "busy" }
  | { status: "ran"; matched: number; opened: number; drifted: number };

export function addDays(day: string, n: number): string {
  return isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));
}

/** Days after a deposit's date within which it must be booked; a Benevity deposit takes the org's setting, `benevityDays`. */
export function windowDays(source: string = DEPOSIT_SOURCE.SHOPIFY, benevityDays: number = BENEVITY_MATCH_WINDOW_DAYS): number {
  return source === DEPOSIT_SOURCE.BENEVITY ? benevityDays : (getIncomeConfig().windowDays ?? DEFAULT_WINDOW_DAYS);
}

/** The idempotency key of the deposit income creates for a payout. */
export function incomeKey(payoutGid: string): string {
  return qbKey("income", payoutGid);
}

/** The days a deposit may be dated: [date − grace, date + window] for a payout, ± the window for Benevity. */
export function matchWindow(payoutDate: string, source: string = DEPOSIT_SOURCE.SHOPIFY, benevityDays: number = BENEVITY_MATCH_WINDOW_DAYS): { from: string; to: string } {
  const grace = source === DEPOSIT_SOURCE.BENEVITY ? benevityDays : (getIncomeConfig().dateGraceDays ?? DEFAULT_DATE_GRACE_DAYS);
  return { from: addDays(payoutDate, -grace), to: addDays(payoutDate, windowDays(source, benevityDays)) };
}

export function depositMatchCandidate(d: QbDeposit): MatchCandidate {
  return { id: d.id, date: d.txnDate, amountCents: d.totalCents, ref: d.depositToAccount ?? undefined, appKey: d.appKey };
}

/**
 * Serialise every reconciliation write for an org (cron, "run now", finance actions).
 * Returns false when `wait` is off and another holder has it.
 */
export async function lockReconciliation(tx: TxClient, orgId: string, wait: boolean): Promise<boolean> {
  if (wait) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('income.reconcile'), hashtext(${orgId}))::text`;
    return true;
  }
  const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtext('income.reconcile'), hashtext(${orgId})) AS locked`;
  return locked;
}

export async function collectPayouts(mirror: PayoutMirror): Promise<PayoutFact[]> {
  const { reconcileFrom } = getIncomeConfig();
  const facts: PayoutFact[] = [];
  for (const p of await mirror.paidPayoutsSince(reconcileFrom ?? new Date(0))) {
    const txns = await mirror.transactions(p.payoutGid);
    const txnNet = txns.reduce((s, t) => s + t.netCents, 0);
    facts.push({
      depositSource: DEPOSIT_SOURCE.SHOPIFY,
      payoutGid: p.payoutGid,
      payoutDate: await orgDay(p.issuedAt),
      netCents: p.netCents,
      sumMismatch: txnNet !== p.netCents,
      source: p.source,
    });
  }
  return facts.sort((a, b) => a.payoutDate.localeCompare(b.payoutDate) || a.payoutGid.localeCompare(b.payoutGid));
}

/** Why the mirror no longer shows a payout as paid, or null while it does. */
function unpaidCause(payout: MirrorPayout | null): string | null {
  if (!payout) return "payout_missing";
  return payout.status === "paid" ? null : `payout_status:${payout.status}`;
}

/**
 * Why a settled row must reopen, or null when its payout and deposit still agree with it. A
 * Benevity row's expected deposit is frozen once posted, so only its deposit is checked.
 */
function driftCause(
  row: PayoutReconciliation,
  payout: MirrorPayout | null,
  deposits: Map<string, QbDeposit>,
): string | null {
  if (!isBenevity(row)) {
    if (row.kind !== RECON_KIND.PAYOUT_NOT_PAID) {
      const unpaid = unpaidCause(payout);
      if (unpaid) return unpaid;
    }
    if (payout && payout.netCents !== row.payoutNetCents) return "payout_amount";
  }
  if (!row.depositId) return null;
  const d = deposits.get(row.depositId);
  if (!d) return "deposit_missing";
  if (d.totalCents !== row.depositTotalCents || d.txnDate !== row.depositTxnDate) return "deposit_changed";
  return null;
}

/**
 * Match every paid payout to exactly one QuickBooks deposit, or raise it for finance.
 * Idempotent; a no-op until a deposit source is bound. Reads the ledger only.
 */
export async function runReconcile(orgId: string, now: Date = new Date()): Promise<ReconcileResult> {
  const { deposits: depositSource, mirror } = getIncomeConfig();
  if (!depositSource) return { status: "unbound" };
  // Without its bank account a deposit in any account could match, so a source without one is not read.
  const accounts = await roleAccounts();
  const banks = { shopify: mirror ? accounts[BANK_ROLE.shopify] : undefined, benevity: accounts[BANK_ROLE.benevity] };
  if (!banks.shopify && !banks.benevity) return { status: "unbound" };
  const bankOf = (source: string) => (source === DEPOSIT_SOURCE.BENEVITY ? banks.benevity : banks.shopify);
  const sources = (Object.keys(banks) as (keyof typeof banks)[]).filter((s) => banks[s]);

  const benevityDays = (await readIncomeSettings(db, orgId)).benevityMatchWindowDays;
  const today = await orgDay(now);
  // Another lane's expected deposits are facts as income holds them; settled ones are past matching.
  const expected = await db.payoutReconciliation.findMany({
    where: { orgId, source: DEPOSIT_SOURCE.BENEVITY, status: { in: [PayoutReconciliationStatus.WAITING, PayoutReconciliationStatus.OPEN] } },
  });
  const facts = [
    ...(mirror && banks.shopify ? await collectPayouts(mirror) : []),
    ...(banks.benevity
      ? expected.map((r): PayoutFact => ({ depositSource: r.source, payoutGid: r.payoutGid, payoutDate: r.payoutDate, netCents: r.payoutNetCents, sumMismatch: false, source: null }))
      : []),
  ];

  // Settled rows are drift-checked against the payout's current state, whether or not it is
  // still paid and inside reconcileFrom. Rows settled after this read are checked next run.
  const settled = await db.payoutReconciliation.findMany({
    where: { orgId, status: { in: SETTLED_STATUSES }, source: { in: sources } },
    select: { source: true, payoutGid: true, depositTxnDate: true },
  });
  const settledPayouts = new Map<string, MirrorPayout | null>();
  for (const { source, payoutGid } of settled) {
    settledPayouts.set(rowKey({ source, payoutGid }), source === DEPOSIT_SOURCE.SHOPIFY && mirror ? await mirror.payout(payoutGid) : null);
  }

  // A waiting payout outside the paid read has left paid, or fell behind reconcileFrom.
  const factKeys = new Set(facts.map((f) => rowKey({ source: f.depositSource, payoutGid: f.payoutGid })));
  const waiting = mirror && banks.shopify
    ? await db.payoutReconciliation.findMany({
        where: { orgId, status: PayoutReconciliationStatus.WAITING, source: DEPOSIT_SOURCE.SHOPIFY },
        select: { source: true, payoutGid: true },
      })
    : [];
  const waitingPayouts = new Map<string, MirrorPayout | null>();
  for (const w of waiting) {
    if (mirror && !factKeys.has(rowKey(w))) waitingPayouts.set(rowKey(w), await mirror.payout(w.payoutGid));
  }

  // Reads only each payout's match window and each settled deposit's booked day, never history.
  const ranges: DayRange[] = [
    ...facts.map((f): DayRange => {
      const w = matchWindow(f.payoutDate, f.depositSource, benevityDays);
      return [w.from, w.to];
    }),
    ...settled.flatMap((r): DayRange[] => (r.depositTxnDate ? [[r.depositTxnDate, r.depositTxnDate]] : [])),
  ];
  const deposits = await depositsIn(depositSource, ranges);
  const switchedOn = await postingOnAt(orgId);
  const depositsById = new Map(deposits.map((d) => [d.id, d]));

  return db.$transaction(
    async (tx) => {
      if (!(await lockReconciliation(tx, orgId, false))) return { status: "busy" } as const;

      const result = { status: "ran" as const, matched: 0, opened: 0, drifted: 0 };
      const rows = await tx.payoutReconciliation.findMany({ where: { orgId } });
      const byKey = new Map(rows.map((r) => [rowKey(r), r]));
      const claimed = new Set(rows.flatMap((r) => (r.depositId ? [r.depositId] : [])));
      const exclusions = await tx.incomeQbMatchExclusion.findMany({ where: { orgId }, select: { qbTxnId: true } });
      const excluded = new Set(exclusions.map((e) => e.qbTxnId));

      // Settled rows whose payout or deposit moved reopen for finance; never re-matched silently.
      for (const row of rows) {
        if (!SETTLED_STATUSES.includes(row.status) || !settledPayouts.has(rowKey(row))) continue;
        const payout = settledPayouts.get(rowKey(row)) ?? null;
        const cause = driftCause(row, payout, depositsById);
        if (!cause) continue;

        if (row.depositId) claimed.delete(row.depositId);
        const updated = await tx.payoutReconciliation.update({
          where: { id: row.id },
          data: {
            status: PayoutReconciliationStatus.OPEN,
            kind: RECON_KIND.DRIFT,
            qbFaultText: null,
            qbFirstFailedAt: null,
            resolution: null,
            origin: null,
            depositId: null,
            depositTxnDate: null,
            depositTotalCents: null,
            payoutNetCents: payout?.netCents ?? row.payoutNetCents,
          },
        });
        byKey.set(rowKey(row), updated);
        await audit(tx, orgId, "reconciliation.drift", row, updated, { userId: null, reason: cause });
        result.drifted++;
      }

      // A waiting payout that left paid has its window to come back; after that, finance settles it.
      for (const row of rows) {
        if (row.status !== PayoutReconciliationStatus.WAITING || !waitingPayouts.has(rowKey(row)) || isClaimed(row, now.getTime())) continue;
        const cause = unpaidCause(waitingPayouts.get(rowKey(row)) ?? null);
        if (!cause || today <= addDays(row.payoutDate, windowDays(row.source, benevityDays))) continue;
        const saved = await tx.payoutReconciliation.update({
          where: { id: row.id },
          data: { status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.PAYOUT_NOT_PAID, qbFaultText: null },
        });
        byKey.set(rowKey(row), saved);
        await audit(tx, orgId, "reconciliation.opened", row, saved, { userId: null, reason: cause });
        result.opened++;
      }

      // The lookup is the shared findMatch with the bank account findOrCreate uses, so the two
      // never disagree. A hit on the payout's own key is a deposit income created.
      const candidates = deposits.map(depositMatchCandidate);
      for (const fact of facts) {
        const key = rowKey({ source: fact.depositSource, payoutGid: fact.payoutGid });
        const row = byKey.get(key);
        if (row && !awaitsDeposit(row)) continue;
        // A post holds this payout; its settle decides it.
        if (row && isClaimed(row, now.getTime())) continue;

        const match = fact.sumMismatch
          ? null
          : findMatch(candidates, {
              date: fact.payoutDate,
              amountCents: fact.netCents,
              ref: bankOf(fact.depositSource),
              key,
              window: matchWindow(fact.payoutDate, fact.depositSource, benevityDays),
              claimedIds: claimed,
              excludedIds: excluded,
            });

        // A payout first seen after switch-on waits for the drain to create it, however late it arrived.
        const onAt = stampOf(switchedOn, fact.depositSource);
        const seenAfterOn = onAt !== null && (row ? row.createdAt > onAt : now > onAt);
        const windowElapsed = !seenAfterOn && today > addDays(fact.payoutDate, windowDays(fact.depositSource, benevityDays));

        const matched = match?.kind === "found" ? depositsById.get(match.id) : undefined;
        const change = judgePayout({ fact, row, match, matched, windowElapsed, seenAfterOn });
        if (!change) continue;
        const saved = row
          ? await tx.payoutReconciliation.update({ where: { id: row.id }, data: change.data })
          : await tx.payoutReconciliation.create({ data: { ...base(orgId, fact, now), ...change.data } });
        if (change.data.depositId != null) claimed.add(change.data.depositId);
        await audit(tx, orgId, change.action, row ?? null, saved, { userId: null, reason: change.reason });
        if (change.counts) result[change.counts]++;
      }

      return result;
    },
    { timeout: 60_000 },
  );
}

/** A payout's new row, waiting for its deposit until the run's change says otherwise. */
function base(orgId: string, fact: PayoutFact, now: Date) {
  return {
    orgId,
    source: fact.depositSource,
    payoutGid: fact.payoutGid,
    payoutDate: fact.payoutDate,
    payoutNetCents: fact.netCents,
    status: PayoutReconciliationStatus.WAITING,
    createdAt: now,
  };
}

/** A row as the audit log keeps it: the fault text is finance's alone, and the log is not. */
function withoutFaultText({ qbFaultText, ...row }: PayoutReconciliation): Omit<PayoutReconciliation, "qbFaultText"> {
  return row;
}

export function audit(
  tx: TxClient,
  orgId: string,
  action: IncomeAuditAction,
  before: PayoutReconciliation | null,
  after: PayoutReconciliation,
  actor: { userId: number | null; username?: string; reason?: string | null; correlationId?: string } = {
    userId: null,
  },
  /** Facts about the action the row does not hold, logged beside its new state. */
  details: Record<string, string | boolean> = {},
): Promise<void> {
  // A finance action that drops a stray-entry warning records the entry, so the orphan sweep never raises it again.
  const kept = strayEntriesOf(after.qbNote);
  const answered = actor.userId === null ? [] : strayEntriesOf(before?.qbNote ?? null).filter((e) => !kept.includes(e));
  return recordAudit(tx, {
    orgId,
    actorUserId: actor.userId,
    actorUsername: actor.username,
    action,
    entityType: "payout_reconciliation",
    entityId: after.id,
    before: before ? withoutFaultText(before) : undefined,
    after: { ...withoutFaultText(after), ...details, ...(answered.length && { answeredEntries: answered.map(answeredEntryRef) }) },
    reason: actor.reason,
    correlationId: actor.correlationId,
  });
}
