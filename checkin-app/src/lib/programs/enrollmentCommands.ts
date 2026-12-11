/**
 * Every enrollment move, one command per outcome. Each runs inside its caller's
 * transaction, writes the compare-and-set from ENROLLMENT_WRITES and the move's own
 * audit row, and reports what matched. The caller owns the locks and the stock
 * change, which wraps the transaction.
 */
import type { Prisma, ProgramParticipant } from "@/generated/prisma/client";
import type { DbClient, TxClient } from "@/lib/db-client";
import { personActor, recordAudit, systemActor } from "@/lib/auditActor";
import { ENROLLMENT_WRITES } from "@/lib/programs/enrollmentState";

export type EnrollmentKey = { programId: number; personId: number };

type Where = Prisma.ProgramParticipantWhereInput;
type Columns = Prisma.ProgramParticipantUpdateManyMutationInput;

/** The request kind a payment-plan request may carry; empty keeps the kind already stated. */
export type RequestKindData = Pick<Columns, "scholarshipRequestKind">;

/** What a hand enrollment records beside the move. */
export type ByHandColumns = Pick<Columns, "pendingSince" | "enrollmentBasis" | "shopifyOrderId" | "seatTakenWithoutSaleAt">;

const keyOf = ({ programId, personId }: EnrollmentKey) => ({ programId_personId: { programId, personId } });

/** Flag a payment-plan request and take its hold. The counts say which half matched. */
export async function requestPaymentPlanWithHold(tx: TxClient, key: EnrollmentKey, kindData: RequestKindData): Promise<{ flipped: number; held: number }> {
    const flipped = (await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.requestFlag.where },
        data: ENROLLMENT_WRITES.requestFlag.data(),
    })).count;
    const held = (await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.takeHold.where },
        data: { ...ENROLLMENT_WRITES.takeHold.data(new Date()), ...kindData },
    })).count;
    return { flipped, held };
}

/** Record a fresh payment-plan request whose hold could not be taken. */
export async function requestPaymentPlanWithoutHold(tx: TxClient, key: EnrollmentKey, kindData: RequestKindData): Promise<number> {
    const { count } = await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.requestWithoutHold.where },
        data: { ...ENROLLMENT_WRITES.requestWithoutHold.data(), ...kindData },
    });
    return count;
}

/** Repeat a request whose hold failed before; a stated kind still overwrites. */
export async function retryPaymentPlanWithoutHold(db: DbClient, key: EnrollmentKey, kindData: RequestKindData): Promise<number> {
    const { count } = await db.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.retryWithoutHold.where },
        data: { ...ENROLLMENT_WRITES.retryWithoutHold.data(), ...kindData },
    });
    return count;
}

/**
 * Approve a pending payment-plan request. A held seat carries over as
 * seatTakenWithoutSaleAt, so withdrawal can return it; a request whose hold
 * failed took no seat and records none. False when no request was pending.
 */
export async function approvePaymentPlan(tx: TxClient, key: EnrollmentKey, actorId: number, wasOrgMemberAtApproval: boolean): Promise<boolean> {
    const approval = { pendingSince: null, wasOrgMemberAtApproval };
    const seatTakenWithoutSaleAt = new Date();
    const held = await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.approveHeld.where },
        data: { ...ENROLLMENT_WRITES.approveHeld.data(), ...approval, seatTakenWithoutSaleAt },
    });

    let auditData: Prisma.InputJsonObject = { ...ENROLLMENT_WRITES.approveHeld.data(), ...approval, seatTakenWithoutSaleAt };
    if (held.count === 0) {
        const unheld = await tx.programParticipant.updateMany({
            where: { ...key, ...ENROLLMENT_WRITES.approveUnheld.where },
            data: { ...ENROLLMENT_WRITES.approveUnheld.data(), ...approval },
        });
        if (unheld.count === 0) return false;
        auditData = { ...ENROLLMENT_WRITES.approveUnheld.data(), ...approval, reason: "payment_plan_approved_no_hold" };
    }

    await tx.auditLog.create({
        data: {
            actorId,
            action: "EDIT",
            tableName: "ProgramParticipant",
            affectedEntityId: key.personId,
            secondaryAffectedEntity: key.programId,
            newData: auditData,
        },
    });
    return true;
}

/**
 * Deny a pending payment-plan request. A held seat stays held and the denial is
 * stamped; a request whose hold failed keeps the refusal in feeHelpRequest and
 * the audit row, while its old flags read as an ordinary unpaid claim. False when
 * no request was pending.
 */
export async function denyPaymentPlan(tx: TxClient, key: EnrollmentKey, actorId: number, deniedAt: Date): Promise<boolean> {
    const held = await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.denyHeld.where },
        data: ENROLLMENT_WRITES.denyHeld.data(deniedAt),
    });

    let auditData: Prisma.InputJsonObject = ENROLLMENT_WRITES.denyHeld.data(deniedAt);
    if (held.count === 0) {
        const noHold = await tx.programParticipant.updateMany({
            where: { ...key, ...ENROLLMENT_WRITES.denyUnheld.where },
            data: ENROLLMENT_WRITES.denyUnheld.data(),
        });
        if (noHold.count === 0) return false;
        auditData = { ...ENROLLMENT_WRITES.denyUnheld.data(), deniedAt: deniedAt.toISOString(), reason: "payment_plan_denied_no_hold" };
    }

    await tx.auditLog.create({
        data: {
            actorId,
            action: "EDIT",
            tableName: "ProgramParticipant",
            affectedEntityId: key.personId,
            secondaryAffectedEntity: key.programId,
            newData: auditData,
        },
    });
    return true;
}

/** Record a hold the board placed by hand on a request whose hold failed. False when the row moved on. */
export async function confirmManualHold(tx: TxClient, key: EnrollmentKey, actorId: number, heldAt: Date): Promise<boolean> {
    const { count } = await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.manualHold.where },
        data: ENROLLMENT_WRITES.manualHold.data(heldAt),
    });
    if (count === 0) return false;

    await tx.auditLog.create({
        data: {
            actorId,
            action: "EDIT",
            tableName: "ProgramParticipant",
            affectedEntityId: key.personId,
            secondaryAffectedEntity: key.programId,
            newData: ENROLLMENT_WRITES.manualHold.data(heldAt),
        },
    });
    return true;
}

/** Record that the order spent a seat on this person; it stays spent when they leave. */
async function spendOrderSeat(tx: TxClient, { programId, personId }: EnrollmentKey, shopifyOrderId: string): Promise<void> {
    await tx.programOrderSeat.createMany({ data: [{ shopifyOrderId, programId, personId }], skipDuplicates: true });
}

/**
 * Activate a pending place paid for by a store order, spending one of its seats.
 * `released` counts the hold the activation cleared; neither matching means the
 * place was not pending.
 */
export async function activateOnPayment(tx: TxClient, key: EnrollmentKey, shopifyOrderId: string): Promise<{ activated: boolean; released: number }> {
    const paid = { pendingSince: null, shopifyOrderId };
    const released = (await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.activateHeld.where },
        data: { ...ENROLLMENT_WRITES.activateHeld.data(), ...paid },
    })).count;
    const unheld = released ? 0 : (await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.activateUnheld.where },
        data: { ...ENROLLMENT_WRITES.activateUnheld.data(), ...paid },
    })).count;
    const activated = released > 0 || unheld > 0;
    if (activated) await spendOrderSeat(tx, key, shopifyOrderId);
    return { activated, released };
}

/**
 * Activate a pending place by hand, recording `byHand(held)` beside the move and
 * the actor's note in the audit row. A matched order spends one of its seats.
 * `held` is 1 when the place carried a hold; null when the place is no longer pending.
 */
export async function activateByHand(
    tx: TxClient,
    key: EnrollmentKey,
    byHand: (held: boolean) => ByHandColumns,
    actorId: number,
    note: string,
): Promise<{ row: ProgramParticipant; held: number } | null> {
    const held = (await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.enrollByHandHeld.where },
        data: { ...ENROLLMENT_WRITES.enrollByHandHeld.data(), ...byHand(true) },
    })).count;
    const unheld = held ? 0 : (await tx.programParticipant.updateMany({
        where: { ...key, ...ENROLLMENT_WRITES.enrollByHandUnheld.where },
        data: { ...ENROLLMENT_WRITES.enrollByHandUnheld.data(), ...byHand(false) },
    })).count;
    if (!held && !unheld) return null;

    const row = await tx.programParticipant.findUniqueOrThrow({ where: keyOf(key) });
    if (row.shopifyOrderId) await spendOrderSeat(tx, key, row.shopifyOrderId);
    await recordAudit(tx, personActor(actorId), {
        action: "EDIT",
        tableName: "ProgramParticipant",
        affectedEntityId: key.personId,
        secondaryAffectedEntity: key.programId,
        newData: { ...row, ...(note && { note }) },
    });
    return { row, held };
}

/**
 * Delete the RSVPs a departing participant holds for this program's events that
 * have not started. Started and past events keep theirs for attendance, and
 * someone who also volunteers on or leads the program keeps theirs.
 */
async function clearFutureRsvps(tx: TxClient, programId: number, personId: number): Promise<void> {
    const staffs = await tx.program.count({
        where: { id: programId, OR: [{ leadMentorId: personId }, { volunteers: { some: { personId } } }] },
    });
    if (staffs > 0) return;
    await tx.rSVP.deleteMany({ where: { personId, event: { programId, startAt: { gt: new Date() } } } });
}

/**
 * Withdraw a place matching `only`, clearing its hold in the same statement, then
 * clear its future RSVPs. The row lock keeps a concurrent request from taking a
 * hold between the read and the write; exactly one concurrent caller wins, and the
 * rest get null. `heldReleased` is 1 when the withdrawal cleared a hold.
 */
export async function withdrawEnrollment(tx: TxClient, key: EnrollmentKey, only: Where, endedAt: Date): Promise<{ heldReleased: number } | null> {
    const locked = await tx.$queryRaw<{ inventoryHeldAt: Date | null }[]>`
        SELECT "inventoryHeldAt" FROM "ProgramParticipant"
        WHERE "programId" = ${key.programId} AND "personId" = ${key.personId} FOR UPDATE`;
    const { count: won } = await tx.programParticipant.updateMany({
        where: { ...key, AND: [ENROLLMENT_WRITES.withdraw.where, only] },
        data: { ...ENROLLMENT_WRITES.withdraw.data(), endedAt },
    });
    if (won === 0) return null;
    await clearFutureRsvps(tx, key.programId, key.personId);
    return { heldReleased: locked[0]?.inventoryHeldAt ? 1 : 0 };
}

/** Delete a place matching `only`, then its future RSVPs. A missing or non-matching row throws P2025. */
export async function removeEnrollment(tx: TxClient, key: EnrollmentKey, only: Where): Promise<ProgramParticipant> {
    const removed = await tx.programParticipant.delete({ where: { ...keyOf(key), ...only } });
    await clearFutureRsvps(tx, key.programId, key.personId);
    return removed;
}

/** Create a first claim and its audit row: ACTIVE on a free program, PENDING on a priced one. */
export async function enrollPlace(tx: TxClient, key: EnrollmentKey, isFree: boolean, actorId: number): Promise<ProgramParticipant> {
    const row = await tx.programParticipant.create({
        data: { ...key, status: isFree ? "ACTIVE" : "PENDING" },
    });
    await recordAudit(tx, personActor(actorId), {
        action: "CREATE",
        tableName: "ProgramParticipant",
        affectedEntityId: key.personId,
        secondaryAffectedEntity: key.programId,
        newData: row,
    });
    return row;
}

/**
 * Reactivate a withdrawn place: ACTIVE on a free program, PENDING on a priced one.
 * It clears the last stint's fields, so its order, plan request and clocks never
 * join the new stint. Null when the place is no longer withdrawn.
 */
export async function reenrollPlace(tx: TxClient, key: EnrollmentKey, isFree: boolean, actorId: number): Promise<ProgramParticipant | null> {
    const reenroll = isFree ? ENROLLMENT_WRITES.reenrollComp : ENROLLMENT_WRITES.reenrollPaid;
    const { count } = await tx.programParticipant.updateMany({
        where: { ...key, ...reenroll.where },
        data: {
            ...reenroll.data(),
            endedAt: null,
            pendingSince: new Date(),
            scholarshipRequestKind: null,
            wasOrgMemberAtApproval: null,
            shopifyOrderId: null,
            seatTakenWithoutSaleAt: null,
            enrollmentBasis: null,
        },
    });
    if (count === 0) return null;
    const row = await tx.programParticipant.findUniqueOrThrow({ where: keyOf(key) });
    await recordAudit(tx, personActor(actorId), {
        action: "EDIT",
        tableName: "ProgramParticipant",
        affectedEntityId: key.personId,
        secondaryAffectedEntity: key.programId,
        newData: row,
    });
    return row;
}

/** Reserve a place for a person: a RESERVED row and its audit row. */
export async function reservePlace(tx: TxClient, key: EnrollmentKey, actorId: number, reservedAt: Date): Promise<ProgramParticipant> {
    const row = await tx.programParticipant.create({
        data: { ...key, status: "RESERVED", pendingSince: null, reservedById: actorId, reservedAt },
    });
    await recordAudit(tx, personActor(actorId), {
        action: "CREATE",
        tableName: "ProgramParticipant",
        affectedEntityId: key.personId,
        secondaryAffectedEntity: key.programId,
        newData: row,
    });
    return row;
}

/**
 * Turn a reservation into a claim: PENDING on a priced run, ACTIVE on a free one.
 * Null when the place is no longer reserved.
 */
export async function confirmReservedPlace(tx: TxClient, key: EnrollmentKey, isFree: boolean, actorId: number): Promise<ProgramParticipant | null> {
    const write = isFree ? ENROLLMENT_WRITES.confirmComp : ENROLLMENT_WRITES.confirmPaid;
    const { count } = await tx.programParticipant.updateMany({
        where: { ...key, ...write.where },
        data: { ...write.data(), pendingSince: isFree ? null : new Date() },
    });
    if (count === 0) return null;
    const confirmed = await tx.programParticipant.findUniqueOrThrow({ where: keyOf(key) });
    await recordAudit(tx, personActor(actorId), {
        action: "EDIT",
        tableName: "ProgramParticipant",
        affectedEntityId: key.personId,
        secondaryAffectedEntity: key.programId,
        newData: confirmed,
    });
    return confirmed;
}

/**
 * Clear a hold left on an ACTIVE place, which no guard admits. Only the caller
 * whose write matches owns the seat's return; false when it was cleared meanwhile.
 */
export async function releaseStrandedHold(tx: TxClient, key: EnrollmentKey, heldAt: Date | null, saleEnded: boolean): Promise<boolean> {
    const { count } = await tx.programParticipant.updateMany({
        where: { ...key, status: "ACTIVE", inventoryHeldAt: { not: null } },
        data: { inventoryHeldAt: null },
    });
    if (count !== 1) return false;
    await recordAudit(tx, systemActor("cron:lifecycle-reconcile"), {
        action: "EDIT",
        tableName: "ProgramParticipant",
        affectedEntityId: key.personId,
        secondaryAffectedEntity: key.programId,
        oldData: {
            status: "ACTIVE",
            inventoryHeldAt: heldAt?.toISOString() ?? null,
            reason: "lifecycle-reconcile: enrollment I1 (stranded hold on ACTIVE)",
        },
        newData: { inventoryHeldAt: null, releaseSkippedSaleEnded: saleEnded },
    });
    return true;
}
