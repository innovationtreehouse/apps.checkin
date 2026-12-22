/**
 * Every enrollment move, one command per outcome. Each runs an ENROLLMENT event,
 * creation or removal on the engine, inside its caller's transaction, and writes
 * the move's own audit row with it. The caller owns the locks and the stock
 * change, which wraps the transaction.
 */
import type { Prisma, ProgramParticipant } from "@/generated/prisma/client";
import type { DbClient, TxClient } from "@/lib/db-client";
import { personActor, recordAudit, systemActor, type AuditActor } from "@/lib/auditActor";
import { applySteps, createAs, remove, type AuditShape } from "@/lib/lifecycle/machine";
import { ENROLLMENT } from "@/lib/programs/enrollmentState";

export type EnrollmentKey = { programId: number; personId: number };

type Where = Prisma.ProgramParticipantWhereInput;
type Columns = Prisma.ProgramParticipantUpdateManyMutationInput;

/** The request kind a payment-plan request may carry; empty keeps the kind already stated. */
export type RequestKindData = Pick<Columns, "scholarshipRequestKind">;

/** What a place taken without a store payment records beside the move. */
export type ByHandColumns = Partial<Pick<ProgramParticipant, "pendingSince" | "enrollmentBasis" | "shopifyOrderId" | "seatTakenWithoutSaleAt" | "claimedAtZeroPrice">>;

/** Who an exit is audited as, and the audit row it writes for the row as the exit left it. */
export type EnrollmentAudit = { actor: AuditActor; record: (row: ProgramParticipant) => AuditShape };

/** The engine's audit choice for an exit: the caller's row, or none when the caller writes none. */
const exitAudit = (audit?: EnrollmentAudit): EnrollmentAudit | { record: "none" } => audit ?? { record: "none" };

/** Written by every activation that is not a $0 claim, so the mark never outlives the claim it describes. */
const NOT_ZERO_PRICE = { claimedAtZeroPrice: false } as const;

const keyOf = ({ programId, personId }: EnrollmentKey) => ({ programId_personId: { programId, personId } });

/**
 * Whether the row's last committed version carries a hold, read without waiting
 * on its lock. A payment-plan decision tries its held event only then, so a hold
 * still uncommitted elsewhere makes its unheld event wait for it and then refuse,
 * leaving the new hold for a decision of its own.
 */
async function committedHold(tx: TxClient, key: EnrollmentKey): Promise<boolean> {
    const row = await tx.programParticipant.findUnique({ where: keyOf(key), select: { inventoryHeldAt: true } });
    return row?.inventoryHeldAt != null;
}

/** The audit row a payment-plan decision writes: the change the board made. */
const decision = (newData: Prisma.InputJsonObject) => (): AuditShape => ({ action: "EDIT", newData });

/** Flag a payment-plan request and take its hold. The counts say which half matched. */
export async function requestPaymentPlanWithHold(tx: TxClient, key: EnrollmentKey, kindData: RequestKindData): Promise<{ flipped: number; held: number }> {
    const { matched } = await applySteps(tx, ENROLLMENT, key, "apply", { with: kindData, record: "none" });
    return { flipped: matched.requestFlag ?? 0, held: matched.takeHold ?? 0 };
}

/** Record a fresh payment-plan request whose hold could not be taken. */
export async function requestPaymentPlanWithoutHold(tx: TxClient, key: EnrollmentKey, kindData: RequestKindData): Promise<number> {
    const { matched } = await applySteps(tx, ENROLLMENT, key, "holdFailed", { with: kindData, record: "none" });
    return matched.requestWithoutHold ?? 0;
}

/** Repeat a request whose hold failed before; a stated kind still overwrites. */
export async function retryPaymentPlanWithoutHold(db: DbClient, key: EnrollmentKey, kindData: RequestKindData): Promise<number> {
    const { matched } = await applySteps(db, ENROLLMENT, key, "holdFailedRetry", { with: kindData, record: "none" });
    return matched.retryWithoutHold ?? 0;
}

/**
 * Approve a pending payment-plan request. A held seat carries over as
 * seatTakenWithoutSaleAt, so withdrawal can return it; a request whose hold
 * failed took no seat and records none. False when no request was pending.
 */
export async function approvePaymentPlan(tx: TxClient, key: EnrollmentKey, actorId: number, wasOrgMemberAtApproval: boolean): Promise<boolean> {
    const actor = personActor(actorId);
    const approval = { pendingSince: null, wasOrgMemberAtApproval };
    const seatTakenWithoutSaleAt = new Date();
    if (await committedHold(tx, key)) {
        const held = await applySteps(tx, ENROLLMENT, key, "approveHeld", {
            actor,
            with: { ...approval, ...NOT_ZERO_PRICE, seatTakenWithoutSaleAt },
            record: decision({ ...ENROLLMENT.steps.approveHeld.data(seatTakenWithoutSaleAt), ...approval, seatTakenWithoutSaleAt }),
        });
        if (held.applied) return true;
    }
    const unheld = await applySteps(tx, ENROLLMENT, key, "approveUnheld", {
        actor,
        with: { ...approval, ...NOT_ZERO_PRICE },
        record: decision({ ...ENROLLMENT.steps.approveUnheld.data(seatTakenWithoutSaleAt), ...approval, reason: "payment_plan_approved_no_hold" }),
    });
    return unheld.applied;
}

/**
 * Deny a pending payment-plan request. A held seat stays held and the denial is
 * stamped; a request whose hold failed keeps the refusal in feeHelpRequest and
 * the audit row, while its old flags read as an ordinary unpaid claim. False when
 * no request was pending.
 */
export async function denyPaymentPlan(tx: TxClient, key: EnrollmentKey, actorId: number, deniedAt: Date): Promise<boolean> {
    const actor = personActor(actorId);
    if (await committedHold(tx, key)) {
        const held = await applySteps(tx, ENROLLMENT, key, "denyHeld", {
            actor,
            at: deniedAt,
            record: decision(ENROLLMENT.steps.denyHeld.data(deniedAt)),
        });
        if (held.applied) return true;
    }
    const unheld = await applySteps(tx, ENROLLMENT, key, "denyUnheld", {
        actor,
        at: deniedAt,
        record: decision({ ...ENROLLMENT.steps.denyUnheld.data(deniedAt), deniedAt: deniedAt.toISOString(), reason: "payment_plan_denied_no_hold" }),
    });
    return unheld.applied;
}

/** Record a hold the board placed by hand on a request whose hold failed. False when the row moved on. */
export async function confirmManualHold(tx: TxClient, key: EnrollmentKey, actorId: number, heldAt: Date): Promise<boolean> {
    const { applied } = await applySteps(tx, ENROLLMENT, key, "manualHold", {
        actor: personActor(actorId),
        at: heldAt,
        record: decision(ENROLLMENT.steps.manualHold.data(heldAt)),
    });
    return applied;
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
    const activate = (event: "activateHeld" | "activateUnheld") =>
        applySteps(tx, ENROLLMENT, key, event, { with: { pendingSince: null, shopifyOrderId, ...NOT_ZERO_PRICE }, record: "none" });
    const released = (await activate("activateHeld")).matched.activateHeld ?? 0;
    const unheld = released ? 0 : (await activate("activateUnheld")).matched.activateUnheld ?? 0;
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
    const actor = personActor(actorId);
    const record = (row: ProgramParticipant): AuditShape => ({ action: "EDIT", newData: { ...row, ...(note && { note }) } });
    const held = (await applySteps(tx, ENROLLMENT, key, "enrollByHandHeld", { actor, with: { ...byHand(true), ...NOT_ZERO_PRICE }, record })).matched.enrollByHandHeld ?? 0;
    const unheld = held ? 0 : (await applySteps(tx, ENROLLMENT, key, "enrollByHandUnheld", { actor, with: { ...byHand(false), ...NOT_ZERO_PRICE }, record })).matched.enrollByHandUnheld ?? 0;
    if (!held && !unheld) return null;
    const row = await tx.programParticipant.findUniqueOrThrow({ where: keyOf(key) });
    if (row.shopifyOrderId) await spendOrderSeat(tx, key, row.shopifyOrderId);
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
 * clear its future RSVPs, with `audit`'s row. The row lock keeps a concurrent
 * request from taking a hold between the read and the write; exactly one
 * concurrent caller wins, and the rest get null. `heldReleased` is 1 when the
 * withdrawal cleared a hold.
 */
export async function withdrawEnrollment(
    tx: TxClient,
    key: EnrollmentKey,
    only: Where,
    endedAt: Date,
    audit?: EnrollmentAudit,
): Promise<{ row: ProgramParticipant; heldReleased: number } | null> {
    const locked = await tx.$queryRaw<{ inventoryHeldAt: Date | null }[]>`
        SELECT "inventoryHeldAt" FROM "ProgramParticipant"
        WHERE "programId" = ${key.programId} AND "personId" = ${key.personId} FOR UPDATE`;
    const withdrawn = await applySteps(tx, ENROLLMENT, key, "withdraw", { ...exitAudit(audit), where: only, with: { endedAt } });
    if (!withdrawn.applied) return null;
    await clearFutureRsvps(tx, key.programId, key.personId);
    const row = await tx.programParticipant.findUniqueOrThrow({ where: keyOf(key) });
    return { row, heldReleased: locked[0]?.inventoryHeldAt ? 1 : 0 };
}

/**
 * Delete a place matching `only` by `removal`, write `audit`'s row, then delete its
 * future RSVPs. A missing or non-matching row throws P2025.
 */
export async function removeEnrollment(
    tx: TxClient,
    key: EnrollmentKey,
    removal: keyof typeof ENROLLMENT.removals,
    only: Where,
    audit?: EnrollmentAudit,
): Promise<ProgramParticipant> {
    const { row } = await remove(tx, ENROLLMENT, key, removal, { ...exitAudit(audit), where: only });
    await clearFutureRsvps(tx, key.programId, key.personId);
    return row;
}

/** Create a first claim and its audit row: ACTIVE when nothing is owed, else PENDING. `columns` are recorded beside it. */
export async function enrollPlace(tx: TxClient, key: EnrollmentKey, isFree: boolean, actorId: number, columns: ByHandColumns = {}): Promise<ProgramParticipant> {
    const row = await createAs(tx, ENROLLMENT, isFree ? "enrollComp" : "enrollPaid", { ...key, ...columns });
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
 * Reactivate a withdrawn place: ACTIVE when nothing is owed, else PENDING.
 * It clears the last stint's fields, so its order, plan request and clocks never
 * join the new stint; `columns` are then recorded. Null when the place is no longer withdrawn.
 */
export async function reenrollPlace(tx: TxClient, key: EnrollmentKey, isFree: boolean, actorId: number, columns: ByHandColumns = {}): Promise<ProgramParticipant | null> {
    const { applied } = await applySteps(tx, ENROLLMENT, key, isFree ? "reenrollComp" : "reenrollPaid", {
        actor: personActor(actorId),
        with: {
            endedAt: null,
            pendingSince: new Date(),
            scholarshipRequestKind: null,
            wasOrgMemberAtApproval: null,
            shopifyOrderId: null,
            seatTakenWithoutSaleAt: null,
            enrollmentBasis: null,
            ...NOT_ZERO_PRICE,
            ...columns,
        },
        record: (row) => ({ action: "EDIT", newData: row }),
    });
    return applied ? tx.programParticipant.findUniqueOrThrow({ where: keyOf(key) }) : null;
}

/** Reserve a place for a person: a RESERVED row and its audit row. */
export async function reservePlace(tx: TxClient, key: EnrollmentKey, actorId: number, reservedAt: Date): Promise<ProgramParticipant> {
    const row = await createAs(tx, ENROLLMENT, "reserve", { ...key, pendingSince: null, reservedById: actorId, reservedAt });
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
 * Turn a reservation into a claim: ACTIVE when nothing is owed, else PENDING. `columns` are recorded beside it.
 * Null when the place is no longer reserved.
 */
export async function confirmReservedPlace(tx: TxClient, key: EnrollmentKey, isFree: boolean, actorId: number, columns: ByHandColumns = {}): Promise<ProgramParticipant | null> {
    const { applied } = await applySteps(tx, ENROLLMENT, key, isFree ? "confirmComp" : "confirmPaid", {
        actor: personActor(actorId),
        with: { pendingSince: isFree ? null : new Date(), ...columns },
        record: (row) => ({ action: "EDIT", newData: row }),
    });
    return applied ? tx.programParticipant.findUniqueOrThrow({ where: keyOf(key) }) : null;
}

/**
 * Clear a hold left on an ACTIVE place, which no other event admits. Only the caller
 * whose write matches owns the seat's return; false when it was cleared meanwhile.
 */
export async function releaseStrandedHold(tx: TxClient, key: EnrollmentKey, heldAt: Date | null, saleEnded: boolean): Promise<boolean> {
    const { applied } = await applySteps(tx, ENROLLMENT, key, "healStrandedHold", {
        actor: systemActor("cron:lifecycle-reconcile"),
        record: () => ({
            action: "EDIT",
            oldData: {
                status: "ACTIVE",
                inventoryHeldAt: heldAt?.toISOString() ?? null,
                reason: "lifecycle-reconcile: enrollment I1 (stranded hold on ACTIVE)",
            },
            newData: { inventoryHeldAt: null, releaseSkippedSaleEnded: saleEnded },
        }),
    });
    return applied;
}
