import prisma from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient as Db } from "@/lib/db-client";
import { VALID_CONTACT_WHERE } from "@/lib/emergencyContacts/valid";
import { openProcess } from "@/lib/membership/lifecycle";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";

/**
 * Households that must have a valid emergency contact: an ACTIVE membership, a
 * submitted application still open, or someone holding a place in an unfinished
 * program, member or not. Never a denied or an archived household.
 */
const NEEDS_CONTACT_WHERE: Prisma.HouseholdWhereInput = {
    archivedAt: null,
    NOT: { orgMembership: { is: { status: "DENIED" } } },
    OR: [
        { orgMembership: { is: { status: "ACTIVE" } } },
        { orgMembership: { is: { processes: { some: { ...openProcess.where, submittedAt: { not: null } } } } } },
        { householdMembers: { some: { programParticipants: { some: { program: { phase: { not: "FINISHED" } }, ...ENROLLED_PARTICIPANT } } } } },
    ],
};

/**
 * The predicate behind the notification count, the menu count and the Membership
 * Audit list: households in {@link NEEDS_CONTACT_WHERE} with zero valid emergency
 * contacts. Returns the household ids so callers can either count or hydrate them.
 */
export async function findHouseholdsMissingValidContact(db: Db = prisma): Promise<number[]> {
    const households = await db.household.findMany({
        where: { ...NEEDS_CONTACT_WHERE, emergencyContacts: { none: VALID_CONTACT_WHERE } },
        select: { id: true },
    });
    return households.map((h) => h.id);
}

export async function countHouseholdsMissingValidContact(db: Db = prisma): Promise<number> {
    return (await findHouseholdsMissingValidContact(db)).length;
}
