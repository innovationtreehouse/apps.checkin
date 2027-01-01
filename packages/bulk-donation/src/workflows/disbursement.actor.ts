import { apply, create, route } from '@checkin/lifecycle';
import { db as defaultDb, isUniqueConstraintError, type DbOrTx } from '../db';
import {
  START_STATE,
  TRIGGERS,
  accepts,
  disbursementMachine,
  recordTransition,
  type DisbursementKey,
  type DisbursementMove,
} from './disbursement.machine';
import { runAccountDetermination, isAllOwnersReady, type ConflictRecord } from '../lib/disbursement-processor';
import { recordEvent } from '../repositories/audit';
import { handOverDeposit } from '../lib/deposit-handover';
import type { DisbursementEvent } from './disbursement.events';
import { DisbursementHoldStatus } from '../generated/prisma/enums';

/** Who/why context recorded on every workflow event. System actions pass nothing. */
export interface AuditContext {
  actorUserId?: number | null;
  actorUsername?: string | null;
  correlationId?: string | null;
}

/** First key of the two-key advisory lock; keeps disbursement locks apart from any other lock class in this DB. */
const DISBURSEMENT_LOCK_CLASS = 0x0b0d_0001;

/**
 * Serializes, until the transaction ends, every reader and writer of one disbursement's gift set:
 * the completion cycle and the upload's completed-check + insert. Callers locking several
 * disbursements take them in sorted order.
 */
export async function lockDisbursementTx(tx: DbOrTx, orgId: string, disbursementId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DISBURSEMENT_LOCK_CLASS}::int, hashtext(${orgId} || ':' || ${disbursementId}))`;
}

/** A cycle lost the disbursement's status row to a concurrent write; a fresh transaction absorbs it. */
class StatusConflictError extends Error {
  constructor(disbursementId: string) {
    super(`Disbursement ${disbursementId}: its status changed under this cycle`);
    this.name = 'StatusConflictError';
  }
}

/**
 * Run one workflow cycle for a disbursement INSIDE an existing transaction: create its status row
 * if it has none, determine its accounts once it is ready, move it to `completed` or `on_hold`, and
 * append audit rows, all atomically with whatever business mutation the caller already did in `tx`.
 *
 * Idempotent: no-op once a disbursement_events row exists. That row, not the status row, proves
 * completion: a disbursement can be completed with no status row.
 */
export async function runDisbursementCycleTx(
  tx: DbOrTx,
  orgId: string,
  disbursementId: string,
  event: DisbursementEvent,
  audit: AuditContext = {},
): Promise<void> {
  const key: DisbursementKey = { orgId, disbursementId };
  await lockDisbursementTx(tx, orgId, disbursementId);
  const done = await tx.disbursementEvent.findFirst({ where: key, select: { id: true } });
  if (done) return;

  const row = await tx.disbursementSnapshot.findFirst({ where: key });
  const state = row?.state ?? START_STATE;

  if (!accepts(state, event.type)) {
    // A trigger of the start state reaching a disbursement that has left it is a redelivery, absorbed
    // so retries stay safe. Any other event is out of order, and is refused.
    if (accepts(START_STATE, event.type)) return;
    throw new Error(`[disbursement] Cannot apply '${event.type}' in state '${state}'`);
  }

  if (!row) await create(tx, disbursementMachine, { ...key, context: JSON.stringify(key) });
  if (event.type === 'OWNER_ASSIGNED' && !event.allReady) return;

  const result = await runAccountDetermination(tx, orgId, disbursementId);
  const move = route(TRIGGERS[event.type], state, result);
  if (state === 'on_hold') await resolvePendingHolds(tx, orgId, disbursementId, new Date(), audit);

  if (result.type === 'ACCOUNT_UNRESOLVED') {
    await createHolds(tx, key, result.conflicts, audit);
    if (row?.state === 'on_hold') await holdAgain(tx, key, row.version, event, audit);
    else await moveTo(tx, key, move, event, audit);
    return;
  }

  await tx.disbursementEvent.create({ data: { ...key, payload: JSON.stringify(result.payload) } });
  await moveTo(tx, key, move, event, audit);
  await recordEvent(tx, {
    ...key,
    entityType: 'disbursement',
    entityId: disbursementId,
    eventType: 'DISBURSEMENT_COMPLETED',
    ...audit,
    payload: result.payload,
  });
}

async function moveTo(tx: DbOrTx, key: DisbursementKey, move: DisbursementMove, event: DisbursementEvent, audit: AuditContext): Promise<void> {
  const moved = await apply(tx, disbursementMachine, key, move, { actor: audit, record: () => ({ ...key, triggeredBy: event.type }) });
  if (!moved.applied) throw new StatusConflictError(key.disbursementId);
}

/** A resubmit that lands on hold again: the state stays, so the engine writes nothing; the version and the audit row record it. */
async function holdAgain(tx: DbOrTx, key: DisbursementKey, version: number, event: DisbursementEvent, audit: AuditContext): Promise<void> {
  const { count } = await tx.disbursementSnapshot.updateMany({
    where: { ...key, state: 'on_hold', version },
    data: { version: version + 1 },
  });
  if (count === 0) throw new StatusConflictError(key.disbursementId);
  await recordTransition(tx, { ...key, triggeredBy: event.type }, 'on_hold', 'on_hold', audit);
}

/** One pending hold per gift whose accounts could not be determined. */
async function createHolds(tx: DbOrTx, key: DisbursementKey, conflicts: ConflictRecord[], audit: AuditContext): Promise<void> {
  for (const conflict of conflicts) {
    await tx.disbursementHold.create({
      data: {
        ...key,
        transactionId: conflict.txId,
        reason: conflict.reason,
        matchedRows: JSON.stringify(conflict.matchedRows),
        status: DisbursementHoldStatus.PENDING,
      },
    });
    await recordEvent(tx, {
      ...key,
      entityType: 'transaction',
      entityId: conflict.txId,
      eventType: 'HOLD_CREATED',
      ...audit,
      payload: { reason: conflict.reason },
    });
  }
}

async function resolvePendingHolds(
  tx: DbOrTx,
  orgId: string,
  disbursementId: string,
  now: Date,
  audit: AuditContext,
): Promise<void> {
  const pendingHolds = await tx.disbursementHold.findMany({
    where: { orgId, disbursementId, status: DisbursementHoldStatus.PENDING },
  });
  if (pendingHolds.length > 0) {
    await tx.disbursementHold.updateMany({
      where: { orgId, disbursementId, status: DisbursementHoldStatus.PENDING },
      data: { status: DisbursementHoldStatus.RESOLVED, resolvedAt: now },
    });
  }
  for (const h of pendingHolds) {
    await recordEvent(tx, {
      orgId, disbursementId,
      entityType: 'transaction', entityId: h.transactionId,
      eventType: 'HOLD_RESOLVED',
      ...audit,
    });
  }
}

/**
 * Compute readiness (single authoritative site) and run an OWNER_ASSIGNED cycle
 * inside the caller's transaction. Use from routes after the owner mutation so
 * the mutation and the workflow advance commit atomically.
 */
export async function runOwnerAssignedCycleTx(tx: DbOrTx, orgId: string, disbursementId: string, audit: AuditContext = {}): Promise<void> {
  await lockDisbursementTx(tx, orgId, disbursementId);
  const allReady = await isAllOwnersReady(tx, orgId, disbursementId);
  await runDisbursementCycleTx(tx, orgId, disbursementId, { type: 'OWNER_ASSIGNED', allReady }, audit);
}

/** Max times sendDisbursementEvent re-runs its transaction on a concurrency conflict. */
const MAX_TX_RETRIES = 5;

/**
 * Is this error a transient write-conflict that a fresh transaction would absorb?
 *
 * On real Postgres, overlapping cycles on the same disbursement race three ways, all of
 * which a retry resolves once the winner has committed (the idempotency guards in
 * runDisbursementCycleTx then turn the loser's re-run into a clean no-op / version-checked
 * update):
 *   - P2002: two cycles both saw no status row, or no completion, and raced its insert;
 *   - StatusConflictError: the compare-and-set on the status row matched nothing;
 *   - a Serializable write-conflict / deadlock, which Prisma surfaces as P2034 (and which
 *     the raw driver may also report as Postgres 40001 / 40P01).
 *
 * Postgres runs these transactions concurrently, so the retry is what keeps a cycle consistent.
 */
function isRetryableTxConflict(err: unknown): boolean {
  if (isUniqueConstraintError(err)) return true;
  const code = (err as { code?: string } | null)?.code;
  if (code === 'P2034' || code === '40001' || code === '40P01') return true;
  return err instanceof StatusConflictError;
}

/**
 * Standalone entry: opens its own transaction and runs one cycle. Used by the
 * resubmit route and by tests.
 *
 * Runs Serializable with a bounded retry loop so concurrent cycles on the same disbursement
 * converge to a single consistent outcome instead of surfacing a write-conflict error.
 */
export async function sendDisbursementEvent(
  orgId: string,
  disbursementId: string,
  event: DisbursementEvent,
  audit: AuditContext = {},
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await defaultDb.$transaction(
        async (tx) => {
          await runDisbursementCycleTx(tx, orgId, disbursementId, event, audit);
        },
        { isolationLevel: 'Serializable' },
      );
      await handOverDeposit(orgId, disbursementId);
      return;
    } catch (err) {
      if (attempt < MAX_TX_RETRIES && isRetryableTxConflict(err)) continue;
      throw err;
    }
  }
}
