import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import { refuseSelfGrant } from "@/lib/membership/selfGrantGuard";
import { gatePositionCheck } from "@/lib/membership/positionCheck";
import { personActor, recordAudit } from "@/lib/auditActor";

export const COPY_PRICE_REQUIRED = "Set the new program's price, or mark it free.";
export const COPY_FREE_WITH_PRICE = "A free program has no price. Clear the prices or untick Free.";

/** One volunteer row of the program being copied. */
export type CopiedVolunteer = { personId: number; isCore: boolean };

/** What a copy takes from its source beyond the form: the announce opt-in and the staff. */
export type CopySource = {
    id: number;
    announceOnOpen: boolean;
    volunteers: CopiedVolunteer[];
    /** Volunteers left behind because their household is archived. */
    skippedVolunteerIds: number[];
};

/**
 * The refusal for a copy's price, or null. A program with both prices null reads
 * as free, so a copy states Free or sets every price its audience pays.
 */
export function copyPriceRefusal(price: { free: unknown; memberCents: number | null; nonMemberCents: number | null; orgMemberOnly: boolean }): string | null {
    if (price.free === true) {
        return price.memberCents == null && price.nonMemberCents == null ? null : COPY_FREE_WITH_PRICE;
    }
    if (price.memberCents == null) return COPY_PRICE_REQUIRED;
    if (!price.orgMemberOnly && price.nonMemberCents == null) return COPY_PRICE_REQUIRED;
    return null;
}

/** The program to copy and its live-household volunteers, or null when it doesn't exist. */
export async function loadCopySource(programId: number): Promise<CopySource | null> {
    const source = await prisma.program.findUnique({
        where: { id: programId },
        select: {
            id: true,
            announceOnOpen: true,
            volunteers: { select: { personId: true, isCore: true, person: { select: { householdId: true } } }, orderBy: { personId: "asc" } },
        },
    });
    if (!source) return null;
    const householdIds = [...new Set(source.volunteers.map((v) => v.person.householdId))];
    const live = new Set((await prisma.household.findMany({ where: { id: { in: householdIds }, archivedAt: null }, select: { id: true } })).map((h) => h.id));
    return {
        id: source.id,
        announceOnOpen: source.announceOnOpen,
        volunteers: source.volunteers.filter((v) => live.has(v.person.householdId)).map(({ personId, isCore }) => ({ personId, isCore })),
        skippedVolunteerIds: source.volunteers.filter((v) => !live.has(v.person.householdId)).map((v) => v.personId),
    };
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

/**
 * Writes the source's volunteers onto the new program as they stand. A volunteer
 * not current on a background check is copied and acknowledged in the actor's name,
 * so they are emailed how to start one. Returns the acknowledgement ids, one per person.
 */
export async function copyVolunteers(tx: TxClient, programId: number, volunteers: readonly CopiedVolunteer[], actorId: number): Promise<number[]> {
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
        const ackId = await gatePositionCheck(tx, { personId: v.personId, position: v.isCore ? "CORE_VOLUNTEER" : "PROGRAM_VOLUNTEER", programId, actorId, acknowledged: true });
        if (ackId !== null) ackIds.push(ackId);
    }
    return ackIds;
}
