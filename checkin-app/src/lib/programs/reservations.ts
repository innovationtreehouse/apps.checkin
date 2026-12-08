import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import type { Program, ProgramParticipant, ProgramParticipantStatus } from "@/generated/prisma/client";
import { ServiceError } from "@checkin/component-kit";
import { orgToday } from "@/lib/appSettings";
import { type AuditActor, personActor, recordAudit, systemActor } from "@/lib/auditActor";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { householdHasAdultLead, householdLeadsWhere } from "@/lib/household/leads";
import { NO_ADULT_LEAD_REFUSAL } from "@/lib/household/adultLead";
import { householdMayEnrol, NO_EMERGENCY_CONTACT_TO_ENROL } from "@/lib/emergencyContacts/service";
import { isMembershipFeeSettledThrough, programCoverageDate } from "@/lib/orgMembership";
import { checkProgramAge, isKnownAdult } from "@/lib/programAge";
import { clearFutureRsvps, deleteAndReleaseHold, lockProgramForClaim, ProgramCapacityError } from "@/lib/program/capacity";
import { ENROLLMENT_WRITES } from "@/lib/programs/enrollmentState";
import { isProgramCheckoutBroken } from "@/lib/programCheckout";
import { isProgramStoreClosed } from "@/lib/programs/storeClosed";
import { sendNotification } from "@/lib/notifications";
import { openPersonAgreementOnEngage } from "@/lib/membership/personAgreementTriggers";
import { insideReminderWindow, reservationRefusal } from "@/lib/programs/reservationRules";

/** How a person on the previous run stands against the new one. Only "eligible" and "membership" may be reserved. */
export type CarryOverVerdict = "eligible" | "membership" | "too young" | "too old" | "no date of birth" | "already on run" | "withdrew from run" | "household archived";

export type CarryOverCandidate = {
    personId: number;
    name: string | null;
    previousStatus: ProgramParticipantStatus;
    ticked: boolean;
    verdict: CarryOverVerdict;
};

export type ReservationBatch = {
    programId: number;
    reserved: number;
    confirmationDeadline: Date | null;
    insideReminderWindow: boolean;
};

const RESERVABLE: ReadonlySet<CarryOverVerdict> = new Set(["eligible", "membership"]);

const NOT_RESERVED = "This person has no reservation on this run. A confirmed or paid place is left through the usual leave path.";

function verdictRefusal(verdict: CarryOverVerdict, name: string | null): string {
    const who = name ?? "This person";
    switch (verdict) {
        case "too young": return `${who} is too young for this run.`;
        case "too old": return `${who} is too old for this run.`;
        case "no date of birth": return `${who} has no date of birth on file, so their age for this run is unknown.`;
        case "already on run": return `${who} is already on this run.`;
        case "withdrew from run": return `${who} withdrew from this run; they enroll again themselves.`;
        case "household archived": return `${who}'s household is archived.`;
        case "eligible":
        case "membership":
            return `${who} may be reserved.`;
    }
}

type Person = { id: number; name: string | null; dateOfBirth: Date | null; isDeclaredAdult: boolean; household: { archivedAt: Date | null } | null };

/** Each person's verdict against `run`; people missing from the database are left out. */
async function verdictsFor(run: Program, personIds: readonly number[]): Promise<Map<number, { person: Person; verdict: CarryOverVerdict }>> {
    const [people, rows, coverage] = await Promise.all([
        prisma.person.findMany({
            where: { id: { in: [...personIds] } },
            select: { id: true, name: true, dateOfBirth: true, isDeclaredAdult: true, household: { select: { archivedAt: true } } },
        }),
        prisma.programParticipant.findMany({ where: { programId: run.id, personId: { in: [...personIds] } }, select: { personId: true, status: true } }),
        run.orgMemberOnly ? programCoverageDate(run) : Promise.resolve(null),
    ]);
    const onRun = new Map(rows.map((r) => [r.personId, r.status]));
    const verdicts = new Map<number, { person: Person; verdict: CarryOverVerdict }>();
    for (const person of people) {
        verdicts.set(person.id, { person, verdict: await verdictOf(run, person, onRun.get(person.id), coverage) });
    }
    return verdicts;
}

async function verdictOf(run: Program, person: Person, onRun: ProgramParticipantStatus | undefined, coverage: Date | null): Promise<CarryOverVerdict> {
    if (onRun === "WITHDRAWN") return "withdrew from run";
    if (onRun) return "already on run";
    if (person.household?.archivedAt) return "household archived";
    const age = checkProgramAge(person, { minAge: run.minAge, maxAge: run.maxAge, asOf: run.startAt });
    if (!age.ok) return age.reason === "dob" ? "no date of birth" : age.label === "Too young" ? "too young" : "too old";
    if (coverage && !(await isMembershipFeeSettledThrough(person.id, coverage))) return "membership";
    return "eligible";
}

async function loadRun(programId: number): Promise<Program> {
    const run = await prisma.program.findUnique({ where: { id: programId } });
    if (!run) throw new ServiceError(404, "Program not found");
    return run;
}

/**
 * The previous run's roster with a verdict per person against run `programId`.
 * Paid and unpaid places start ticked when they may be reserved; withdrawn and
 * still-reserved places start unticked.
 */
export async function carryOverCandidates(programId: number): Promise<CarryOverCandidate[]> {
    const run = await loadRun(programId);
    if (run.previousRunId === null) return [];
    const previous = await prisma.programParticipant.findMany({
        where: { programId: run.previousRunId },
        select: { personId: true, status: true, person: { select: { name: true } } },
        orderBy: [{ person: { name: "asc" } }, { personId: "asc" }],
    });
    const verdicts = await verdictsFor(run, previous.map((p) => p.personId));
    return previous.flatMap((p) => {
        const judged = verdicts.get(p.personId);
        if (!judged) return [];
        const carries = p.status === "ACTIVE" || p.status === "PENDING";
        return [{
            personId: p.personId,
            name: p.person.name,
            previousStatus: p.status,
            ticked: carries && RESERVABLE.has(judged.verdict),
            verdict: judged.verdict,
        }];
    });
}

/**
 * Reserve places on run `programId` for `personIds`, in one transaction under the
 * capacity lock: every person or none. Each place holds a seat and owes nothing;
 * each writes a notice for the household's nightly summary.
 */
export async function reservePlaces(programId: number, personIds: readonly number[], actorId: number): Promise<ReservationBatch> {
    const ids = [...new Set(personIds)];
    if (ids.length === 0) throw new ServiceError(400, "Choose at least one person to reserve.");
    const run = await loadRun(programId);
    const today = await orgToday();
    const refusal = reservationRefusal(run, today);
    if (refusal) throw new ServiceError(409, refusal);

    const verdicts = await verdictsFor(run, ids);
    for (const id of ids) {
        const judged = verdicts.get(id);
        if (!judged) throw new ServiceError(404, "Person not found");
        if (!RESERVABLE.has(judged.verdict)) throw new ServiceError(409, verdictRefusal(judged.verdict, judged.person.name));
    }

    const reservedAt = new Date();
    try {
        await prisma.$transaction(async (tx) => {
            await lockProgramForClaim(tx, programId, ids.length, true);
            await lockLiveHouseholdsOf(tx, ids);
            // The settings are read again under the lock, so a switch-off or deadline move waiting on it is honoured.
            const locked = await tx.program.findUniqueOrThrow({ where: { id: programId } });
            const lockedRefusal = reservationRefusal(locked, today);
            if (lockedRefusal) throw new ServiceError(409, lockedRefusal);
            for (const personId of ids) {
                const row = await tx.programParticipant.create({
                    data: { programId, personId, status: "RESERVED", pendingSince: null, reservedById: actorId, reservedAt },
                });
                await recordAudit(tx, personActor(actorId), {
                    action: "CREATE",
                    tableName: "ProgramParticipant",
                    affectedEntityId: personId,
                    secondaryAffectedEntity: programId,
                    newData: row,
                });
                await tx.reservationNotice.create({ data: { personId, programId, kind: "RESERVED" } });
            }
        });
    } catch (e) {
        throw claimRefusal(e);
    }
    return batchOn(run, ids.length, today);
}

/** A capacity or duplicate-row failure while reserving, as the refusal the leader reads. */
function claimRefusal(e: unknown): unknown {
    if (e instanceof ProgramCapacityError) {
        return new ServiceError(409, `Only ${e.spotsLeft} place${e.spotsLeft === 1 ? " is" : "s are"} left on this run. Untick people or ask the Board for more places.`);
    }
    if (isPrismaError(e, "P2002")) return new ServiceError(409, "Someone here was added to this run meanwhile. Reload and try again.");
    return e;
}

function batchOn(run: Program, reserved: number, today: Date): ReservationBatch {
    return {
        programId: run.id,
        reserved,
        confirmationDeadline: run.confirmationDeadline,
        insideReminderWindow: run.confirmationDeadline !== null && insideReminderWindow(run.confirmationDeadline, run.confirmationReminderDays, today),
    };
}

/**
 * Move `personId`'s reservation from run `fromProgramId` to run `toProgramId` in
 * one transaction: the new place is judged as {@link reservePlaces} judges it, and
 * the old one must still be RESERVED. Both notices are queued, so the nightly
 * summary reads "moved from A to B".
 */
export async function movePlace(fromProgramId: number, toProgramId: number, personId: number, actorId: number): Promise<ReservationBatch> {
    if (fromProgramId === toProgramId) throw new ServiceError(400, "Choose a different run to move this place to.");
    const [from, to] = await Promise.all([loadRun(fromProgramId), loadRun(toProgramId)]);
    const today = await orgToday();
    const refusal = reservationRefusal(to, today);
    if (refusal) throw new ServiceError(409, refusal);

    const judged = (await verdictsFor(to, [personId])).get(personId);
    if (!judged) throw new ServiceError(404, "Person not found");
    if (!RESERVABLE.has(judged.verdict)) throw new ServiceError(409, verdictRefusal(judged.verdict, judged.person.name));

    const actor = personActor(actorId);
    try {
        await prisma.$transaction(async (tx) => {
            // Both program rows are locked in ascending id order, so a move the other way cannot deadlock with this one.
            if (fromProgramId < toProgramId) await lockProgramRow(tx, fromProgramId);
            await lockProgramForClaim(tx, toProgramId, 1, true);
            if (fromProgramId > toProgramId) await lockProgramRow(tx, fromProgramId);
            await lockLiveHouseholdsOf(tx, [personId]);
            const locked = await tx.program.findUniqueOrThrow({ where: { id: toProgramId } });
            const lockedRefusal = reservationRefusal(locked, today);
            if (lockedRefusal) throw new ServiceError(409, lockedRefusal);

            const old = await tx.programParticipant.findUnique({ where: { programId_personId: { programId: fromProgramId, personId } }, select: { status: true } });
            if (!old) throw new ServiceError(404, `${judged.person.name ?? "This person"} has no place on ${from.name}.`);
            if (old.status !== "RESERVED") throw new ServiceError(409, NOT_RESERVED);
            // A RESERVED row holds no Shopify stock, so removing it owes no stock change.
            const removed = await tx.programParticipant.delete({ where: { programId_personId: { programId: fromProgramId, personId }, status: "RESERVED" } });
            await clearFutureRsvps(tx, fromProgramId, personId);
            await recordAudit(tx, actor, {
                action: "DELETE",
                tableName: "ProgramParticipant",
                affectedEntityId: personId,
                secondaryAffectedEntity: fromProgramId,
                oldData: removed,
            });
            await tx.reservationNotice.create({ data: { personId, programId: fromProgramId, kind: "RELEASED" } });

            const row = await tx.programParticipant.create({
                data: { programId: toProgramId, personId, status: "RESERVED", pendingSince: null, reservedById: actorId, reservedAt: new Date() },
            });
            await recordAudit(tx, actor, {
                action: "CREATE",
                tableName: "ProgramParticipant",
                affectedEntityId: personId,
                secondaryAffectedEntity: toProgramId,
                newData: row,
            });
            await tx.reservationNotice.create({ data: { personId, programId: toProgramId, kind: "RESERVED" } });
        });
    } catch (e) {
        if (isPrismaError(e, "P2025")) throw new ServiceError(409, "This place changed meanwhile. Reload and try again.");
        throw claimRefusal(e);
    }
    return batchOn(to, 1, today);
}

async function lockProgramRow(tx: TxClient, programId: number): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "Program" WHERE id = ${programId} FOR UPDATE`;
}

/** Remove a reservation (a RESERVED row only), queuing a notice for the household's nightly summary. */
export async function unreservePlace(programId: number, personId: number, actorId: number): Promise<void> {
    const run = await loadRun(programId);
    await removeReservation(run, personId, {
        actor: personActor(actorId),
        inRequest: true,
        alsoInTx: async (tx) => {
            await tx.reservationNotice.create({ data: { personId, programId, kind: "RELEASED" } });
        },
    });
}

/**
 * The nightly sweep releases an unconfirmed reservation on a run whose deadline is
 * still before `today` under the program lock, so a deadline moved meanwhile
 * releases nothing (404). `alsoInTx` commits with the release.
 */
export async function releaseAtDeadline(run: Program, personId: number, today: Date, alsoInTx: (tx: TxClient) => Promise<void>): Promise<void> {
    await removeReservation(run, personId, {
        actor: systemActor("cron:nightly"),
        inRequest: false,
        deadlineBefore: today,
        alsoInTx,
    });
}

type RemoveOptions = {
    actor: AuditActor;
    inRequest: boolean;
    /** Remove the row only while the run's deadline is before this day. */
    deadlineBefore?: Date;
    alsoInTx?: (tx: TxClient) => Promise<void>;
};

async function removeReservation(run: Program, personId: number, { actor, inRequest, deadlineBefore, alsoInTx }: RemoveOptions): Promise<void> {
    const only = deadlineBefore ? { status: "RESERVED" as const, program: { confirmationDeadline: { lt: deadlineBefore } } } : "RESERVED" as const;
    try {
        await deleteAndReleaseHold(run.id, personId, run, only, {
            inRequest,
            audit: async (tx, enrollment: ProgramParticipant) => {
                await recordAudit(tx, actor, {
                    action: "DELETE",
                    tableName: "ProgramParticipant",
                    affectedEntityId: personId,
                    secondaryAffectedEntity: run.id,
                    oldData: enrollment,
                });
                await alsoInTx?.(tx);
            },
        });
    } catch (e) {
        if (isPrismaError(e, "P2025")) throw new ServiceError(404, NOT_RESERVED);
        throw e;
    }
}

/** A family member acting on a reservation, read from the database. */
export type FamilyActor = { id: number };

/**
 * Who may act for the family on `personId`'s reservation: the person, if a known
 * adult, or a known-adult lead of their household. Read from the database, so a
 * session's stale age or household never decides it.
 */
async function assertActsForFamily(actor: FamilyActor, personId: number, today: Date): Promise<{ householdId: number }> {
    const person = await prisma.person.findUnique({ where: { id: personId }, select: { householdId: true, dateOfBirth: true, isDeclaredAdult: true } });
    if (!person) throw new ServiceError(404, "Person not found");
    if (actor.id === personId) {
        if (!isKnownAdult(person, today)) {
            throw new ServiceError(403, person.dateOfBirth
                ? "A household lead confirms a place for someone under 18."
                : "Add your date of birth (or confirm you are over 25) before confirming your place.");
        }
        return { householdId: person.householdId };
    }
    const lead = await prisma.person.findFirst({ where: { id: actor.id, ...householdLeadsWhere(person.householdId) }, select: { dateOfBirth: true, isDeclaredAdult: true } });
    if (!lead) throw new ServiceError(403, "Only the person or a lead of their household acts on this place.");
    if (!isKnownAdult(lead, today)) {
        throw new ServiceError(403, lead.dateOfBirth
            ? "A household lead under 18 can't confirm a place."
            : "Add your date of birth (or confirm you are over 25) before confirming a place.");
    }
    return { householdId: person.householdId };
}

async function reservedRow(programId: number, personId: number): Promise<void> {
    const row = await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } }, select: { status: true } });
    if (row?.status !== "RESERVED") throw new ServiceError(404, "There is no reservation to act on. It may have been confirmed, declined or released.");
}

/**
 * The family confirms a reservation: their own enroll checks run here, and the
 * place becomes an ordinary claim, PENDING on a priced run or ACTIVE on a free one.
 */
export async function confirmReservation(programId: number, personId: number, actor: FamilyActor): Promise<ProgramParticipant> {
    const run = await loadRun(programId);
    const today = await orgToday();
    const { householdId } = await assertActsForFamily(actor, personId, today);
    await reservedRow(programId, personId);

    if (run.confirmationDeadline && run.confirmationDeadline.getTime() < today.getTime()) {
        throw new ServiceError(409, "The confirmation deadline has passed, so this place is being released.");
    }
    if (!(await householdHasAdultLead(prisma, householdId, today))) throw new ServiceError(403, NO_ADULT_LEAD_REFUSAL);
    if (!(await householdMayEnrol(prisma, householdId))) throw new ServiceError(400, NO_EMERGENCY_CONTACT_TO_ENROL);
    if (run.orgMemberOnly && !(await isMembershipFeeSettledThrough(personId, await programCoverageDate(run)))) {
        throw new ServiceError(409, "This run is for Treehouse Members, and the household's membership does not cover its year yet. Renew, then confirm.");
    }
    const isFree = (run.orgMemberPriceCents ?? 0) === 0 && (run.nonOrgMemberPriceCents ?? 0) === 0;
    if (!isFree && isProgramCheckoutBroken(run, await isProgramStoreClosed())) {
        throw new ServiceError(409, "This run has a price but no payment link yet, so the place can't be confirmed. Ask the program's leader to tell the Board.");
    }

    const write = isFree ? ENROLLMENT_WRITES.confirmComp : ENROLLMENT_WRITES.confirmPaid;
    const row = await prisma.$transaction(async (tx) => {
        await lockLiveHouseholdsOf(tx, [personId]);
        const { count } = await tx.programParticipant.updateMany({
            where: { programId, personId, ...write.where },
            data: { ...write.data(), pendingSince: isFree ? null : new Date() },
        });
        if (count === 0) throw new ServiceError(409, "This place changed meanwhile. Reload and try again.");
        const confirmed = await tx.programParticipant.findUniqueOrThrow({ where: { programId_personId: { programId, personId } } });
        await recordAudit(tx, personActor(actor.id), {
            action: "EDIT",
            tableName: "ProgramParticipant",
            affectedEntityId: personId,
            secondaryAffectedEntity: programId,
            newData: confirmed,
        });
        return confirmed;
    });
    await sendNotification(personId, "PROGRAM_ENROLLMENT", { programName: run.name });
    await openPersonAgreementOnEngage(personId);
    return row;
}

/** The family declines a reservation: the row is removed and the seat is free at once. */
export async function declineReservation(programId: number, personId: number, actor: FamilyActor): Promise<void> {
    const run = await loadRun(programId);
    await assertActsForFamily(actor, personId, await orgToday());
    await reservedRow(programId, personId);
    await removeReservation(run, personId, { actor: personActor(actor.id), inRequest: true });
}
