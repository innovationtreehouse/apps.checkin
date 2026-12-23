import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import { refuseSelfGrant } from "@/lib/membership/selfGrantGuard";
import { gatePositionCheck, lacksCurrentCheck } from "@/lib/membership/positionCheck";
import { isKnownAdult } from "@/lib/programAge";
import { orgToday } from "@/lib/appSettings";
import { personActor, recordAudit } from "@/lib/auditActor";
import { enqueueCoreVolunteerChange } from "@/lib/changeNotices";

export const PROGRAM_PRICE_REQUIRED = "Set the new program's price, or mark it free.";
export const PROGRAM_FREE_WITH_PRICE = "A free program has no price. Clear the prices or untick Free.";

/** One volunteer row of the program being copied. */
export type CopiedVolunteer = { personId: number; isCore: boolean };

/** What a copy takes from its source beyond the form: the announce opt-in and the staff. */
export type CopySource = {
    id: number;
    announceOnOpen: boolean;
    volunteers: CopiedVolunteer[];
    /** Volunteers left behind because their household is archived. */
    skippedVolunteerIds: number[];
    /** Core volunteers copied as plain volunteers because they are not now a known adult. */
    demotedCoreIds: number[];
};

/**
 * The refusal for a new program's price, or null. A program with both prices null
 * reads as free, so a create, a copy and a next run each state Free or set every
 * price their audience pays.
 */
export function programPriceRefusal(price: { free: unknown; orgMemberCents: number | null; nonOrgMemberCents: number | null; orgMemberOnly: boolean }): string | null {
    if (price.free === true) {
        return price.orgMemberCents == null && price.nonOrgMemberCents == null ? null : PROGRAM_FREE_WITH_PRICE;
    }
    if (price.orgMemberCents == null) return PROGRAM_PRICE_REQUIRED;
    if (!price.orgMemberOnly && price.nonOrgMemberCents == null) return PROGRAM_PRICE_REQUIRED;
    return null;
}

/**
 * The program to copy and the volunteers a hand-add would accept, or null when it
 * doesn't exist. As in the volunteers route, an archived household's member is not
 * added and a core volunteer must be a known adult; the copy skips or demotes
 * instead of refusing.
 */
export async function loadCopySource(programId: number): Promise<CopySource | null> {
    const source = await prisma.program.findUnique({
        where: { id: programId },
        select: {
            id: true,
            announceOnOpen: true,
            volunteers: {
                select: { personId: true, isCore: true, person: { select: { householdId: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true } } },
                orderBy: { personId: "asc" },
            },
        },
    });
    if (!source) return null;
    const householdIds = [...new Set(source.volunteers.map((v) => v.person.householdId))];
    const live = new Set((await prisma.household.findMany({ where: { id: { in: householdIds }, archivedAt: null }, select: { id: true } })).map((h) => h.id));
    const today = await orgToday();
    const kept = source.volunteers.filter((v) => live.has(v.person.householdId));
    const demoted = kept.filter((v) => v.isCore && !isKnownAdult(v.person, today)).map((v) => v.personId);
    return {
        id: source.id,
        announceOnOpen: source.announceOnOpen,
        volunteers: kept.map(({ personId, isCore }) => ({ personId, isCore: isCore && !demoted.includes(personId) })),
        skippedVolunteerIds: source.volunteers.filter((v) => !live.has(v.person.householdId)).map((v) => v.personId),
        demotedCoreIds: demoted,
    };
}

/** How many of the volunteers are not current, on `today` (an org calendar day), on the background check their position needs. */
export async function countLapsedChecks(volunteers: readonly CopiedVolunteer[], today: Date): Promise<number> {
    let lapsed = 0;
    for (const v of volunteers) if (await lacksCurrentCheck(prisma, v.personId, today)) lapsed++;
    return lapsed;
}

/** The refusal a copy answers until the Board acknowledges its volunteers' lapsed checks. */
export function lapsedCheckMessage(count: number): string {
    return `${count} volunteer${count === 1 ? " isn't" : "s aren't"} current on a background check. Acknowledge to copy ${count === 1 ? "them" : "them all"} anyway; each is emailed how to start a check.`;
}

/**
 * Whether copying the source's volunteers would grant the actor or their household
 * volunteer standing. Writes the refusal's audit row when it would.
 */
export async function refuseCopiedVolunteers(actorId: number, source: CopySource): Promise<boolean> {
    const people = await prisma.person.findMany({
        where: { id: { in: source.volunteers.map((v) => v.personId) } },
        select: { id: true, householdId: true },
    });
    for (const v of source.volunteers) {
        const householdId = people.find((p) => p.id === v.personId)?.householdId ?? null;
        const refused = await refuseSelfGrant(prisma, actorId, { personId: v.personId, householdId }, {
            table: "ProgramVolunteer",
            attempted: { copiedFromProgramId: source.id, isCore: v.isCore },
        });
        if (refused) return true;
    }
    return false;
}

/** Writes, in the copy's transaction, the email telling each copied core volunteer they are a core volunteer of the new program. */
export async function enqueueCopiedCoreVolunteers(tx: TxClient, program: { id: number; name: string }, volunteers: readonly CopiedVolunteer[]): Promise<number[]> {
    const ids: number[] = [];
    for (const v of volunteers) if (v.isCore) ids.push(await enqueueCoreVolunteerChange(tx, program, v.personId, true, "copied"));
    return ids;
}

/**
 * Writes the volunteers onto the new program, each through the hand-add's
 * background-check gate. Returns the acknowledgement ids, one per person.
 */
export async function copyVolunteers(tx: TxClient, programId: number, volunteers: readonly CopiedVolunteer[], actorId: number, acknowledged: boolean, today: Date): Promise<number[]> {
    const ackIds: number[] = [];
    for (const v of volunteers) {
        const created = await tx.programVolunteer.create({ data: { programId, personId: v.personId, isCore: v.isCore } });
        await recordAudit(tx, personActor(actorId), {
            action: "CREATE",
            tableName: "ProgramVolunteer",
            affectedEntityId: v.personId,
            secondaryAffectedEntity: programId,
            newData: created,
        });
        const ackId = await gatePositionCheck(tx, { personId: v.personId, position: v.isCore ? "CORE_VOLUNTEER" : "PROGRAM_VOLUNTEER", programId, actorId, acknowledged, today });
        if (ackId !== null) ackIds.push(ackId);
    }
    return ackIds;
}
