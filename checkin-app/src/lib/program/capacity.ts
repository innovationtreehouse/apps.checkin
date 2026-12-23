import type { TxClient } from "@/lib/db-client";
import type { Prisma, ProgramParticipant, ProgramParticipantStatus } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { changeProgramStockWith, type StockWriteOptions } from "@/lib/shopify/stock";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { isSaleEnded } from "@/lib/programs/saleState";
import { STATES as ENROLLMENT_STATES } from "@/lib/programs/enrollmentState";
import { removeEnrollment, withdrawEnrollment, type EnrollmentAudit } from "@/lib/programs/enrollmentCommands";
import { ServiceError } from "@checkin/component-kit";
import { orgToday } from "@/lib/appSettings";

/** Seats Shopify counts as taken out of public stock: every ACTIVE seat and every held PENDING seat. */
export function countStockTakenSeats(programId: number, db: TxClient = prisma): Promise<number> {
    return db.programParticipant.count({
        where: {
            programId,
            OR: [ENROLLMENT_STATES.ACTIVE.where, ENROLLMENT_STATES.PENDING_HELD.where, ENROLLMENT_STATES.PENDING_HELD_DENIED.where],
        },
    });
}

/** Places left on a program capped at `maxParticipants`; negative once the Board has overfilled it. */
export async function placesLeft(tx: TxClient, programId: number, maxParticipants: number): Promise<number> {
    return maxParticipants - await tx.programParticipant.count({ where: { programId, ...ENROLLED_PARTICIPANT } });
}

/** Thrown by {@link lockProgramForClaim} when a program is full. */
export class ProgramCapacityError extends Error {
    constructor(public readonly spotsLeft: number) {
        super("Program has reached maximum capacity.");
        this.name = "ProgramCapacityError";
    }
}

/** Refusal texts for a new claim while the program is off sale; a Board override may seat past either. */
export const ENROLLMENT_CLOSED = "Program enrollment is currently closed.";
export const SALE_ENDED = "Sales for this program have ended.";

/** Thrown by {@link lockProgramForClaim} when the locked row shows enrollment closed or the sale ended. */
export class ProgramOffSaleError extends Error {
    constructor(message: typeof ENROLLMENT_CLOSED | typeof SALE_ENDED) {
        super(message);
        this.name = "ProgramOffSaleError";
    }
}

/** Refusal text for a new claim on a program that has ended. */
export const PROGRAM_ENDED_NO_CLAIMS = "This program has ended, so it takes no new enrollments.";

/**
 * Lock the Program row, then judge a new claim on what the row holds under the
 * lock: an ended program takes no claim ({@link ServiceError} 409), and a capped
 * one must have room for `seats` more ({@link ProgramCapacityError}, carrying the
 * spots left). The cap is read under the lock too, so a capacity cut committed
 * before the lock is honoured and one waiting on it counts this claim. A count
 * outside the lock is a TOCTOU race under Read Committed; the `FOR UPDATE`
 * serializes claims and cap edits for the program until commit.
 *
 * With `onSaleOn`, the claim must also find enrollment open and the sale not
 * ended on that day ({@link ProgramOffSaleError}). Callers that seat on a run
 * still closed to the public, such as leader reservations, leave it out.
 */
export async function lockProgramForClaim(
    tx: TxClient,
    programId: number,
    seats: number,
    enforceCapacity: boolean,
    onSaleOn?: Date,
): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "Program" WHERE id = ${programId} FOR UPDATE`;
    const program = await tx.program.findUnique({
        where: { id: programId },
        select: { phase: true, maxParticipants: true, enrollmentStatus: true, startAt: true, offSaleAt: true, saleEndedAt: true },
    });
    if (!program) throw new ServiceError(404, "Program not found");
    if (program.phase === "FINISHED") throw new ServiceError(409, PROGRAM_ENDED_NO_CLAIMS);
    if (onSaleOn) {
        if (program.enrollmentStatus === "CLOSED") throw new ProgramOffSaleError(ENROLLMENT_CLOSED);
        if (isSaleEnded(program, onSaleOn)) throw new ProgramOffSaleError(SALE_ENDED);
    }
    if (!enforceCapacity || program.maxParticipants === null) return;

    const left = await placesLeft(tx, programId, program.maxParticipants);
    if (seats > left) throw new ProgramCapacityError(Math.max(0, left));
}

type Only = ProgramParticipantStatus | Prisma.ProgramParticipantWhereInput;

/**
 * How an exit runs: `audit` is the exit's audit row, written inside its transaction so
 * neither commits without the other, and `alsoInTx` commits with them.
 */
export interface ExitOptions extends StockWriteOptions {
    audit?: EnrollmentAudit;
    alsoInTx?: (tx: TxClient) => Promise<void>;
}

function onlyWhere(only?: Only): Prisma.ProgramParticipantWhereInput {
    return typeof only === "string" ? { status: only } : only ?? {};
}

/** +1 when a seat taken out of Shopify without a sale comes back, unless the sale has ended. */
async function seatReturnDelta(tx: TxClient, programId: number, released: boolean, today: Date): Promise<number> {
    if (!released) return 0;
    const sale = await tx.program.findUnique({ where: { id: programId }, select: { startAt: true, offSaleAt: true, saleEndedAt: true } });
    return sale && isSaleEnded(sale, today) ? 0 : 1;
}

/**
 * Delete a participant who never really took part (the never-there exit) and
 * put its seat back on sale (+1) when the seat was taken out of Shopify without
 * a payment, exactly once: a scholarship hold (inventoryHeldAt set), or a
 * comped/approved place whose -1 is on record (seatTakenWithoutSaleAt). A paid
 * place returns nothing; a person decides that at the store.
 *
 * `delete()` IS the atomicity boundary: a second delete() throws Prisma P2025
 * (row already gone), which callers handle as an idempotent no-op. `only` makes
 * the delete conditional on the row in the same statement, so a payment that
 * lands between a caller's check and this delete cannot slip through; a
 * mismatch throws P2025 like a missing row.
 *
 * Never throws on the Shopify leg (the stock writer already logs + emails on
 * failure); `shopifyOk` lets the caller surface a non-fatal warning.
 */
export async function deleteAndReleaseHold(
    programId: number,
    personId: number,
    program: { shopifyVariantId?: string | null },
    only?: Only,
    { audit, alsoInTx, ...stockOptions }: ExitOptions = {},
): Promise<{ enrollment: ProgramParticipant; released: boolean; shopifyOk: boolean }> {
    const today = await orgToday();
    const { result, landed } = await changeProgramStockWith({ id: programId, shopifyVariantId: program.shopifyVariantId }, "hold-release", async (tx) => {
        const key = { programId, personId };
        const current = await tx.programParticipant.findUnique({ where: { programId_personId: key }, select: { status: true } });
        const removal = current?.status === "RESERVED" ? "dropReservation" : "remove";
        const enrollment = await removeEnrollment(tx, key, removal, onlyWhere(only), audit);
        await alsoInTx?.(tx);
        const unsoldPlace = enrollment.status === "ACTIVE" && enrollment.seatTakenWithoutSaleAt !== null;
        const released = !!enrollment.inventoryHeldAt || unsoldPlace;
        return { result: { enrollment, released }, delta: await seatReturnDelta(tx, programId, released, today) };
    }, stockOptions);
    return { ...result, shopifyOk: landed };
}

/**
 * Withdraw a participant who took part and left: the row stays as history,
 * status WITHDRAWN with endedAt set. A seat taken out of Shopify without a sale
 * goes back on sale (+1) exactly as {@link deleteAndReleaseHold} returns it.
 *
 * One locked statement moves the row to WITHDRAWN and clears its hold: exactly
 * one concurrent caller wins, and the rest get null. Null also means no row
 * matched `only` or none exists; the caller tells those apart.
 */
export async function withdrawParticipant(
    programId: number,
    personId: number,
    program: { shopifyVariantId?: string | null },
    only?: Only,
    { audit, alsoInTx, ...stockOptions }: ExitOptions = {},
): Promise<{ enrollment: ProgramParticipant; released: boolean; shopifyOk: boolean } | null> {
    const today = await orgToday();
    const { result, landed } = await changeProgramStockWith({ id: programId, shopifyVariantId: program.shopifyVariantId }, "hold-release", async (tx) => {
        const withdrawn = await withdrawEnrollment(tx, { programId, personId }, onlyWhere(only), new Date(), audit);
        if (!withdrawn) return { result: null, delta: 0 };
        const { row: enrollment, heldReleased } = withdrawn;
        await alsoInTx?.(tx);
        const released = heldReleased === 1 || enrollment.seatTakenWithoutSaleAt !== null;
        return { result: { enrollment, released }, delta: await seatReturnDelta(tx, programId, released, today) };
    }, stockOptions);
    return result && { ...result, shopifyOk: landed };
}
