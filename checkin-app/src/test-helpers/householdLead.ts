import type { Prisma, PrismaClient } from "@/generated/prisma/client";

export const HOUSEHOLD_LEAD_NAME = "Household Lead";

/**
 * Creates a household with a lead of its own, for a person under test who must not be one.
 * Returns its id: Prisma cannot create other members while creating a person's household.
 * Pass `fixtureClient`.
 */
export async function householdWithLead(
    client: Pick<PrismaClient, "household">,
    data: Omit<Prisma.HouseholdCreateInput, "householdMembers">,
    lead: { name?: string; email?: string } = {},
): Promise<number> {
    const household = await client.household.create({
        data: {
            ...data,
            householdMembers: { create: { name: HOUSEHOLD_LEAD_NAME, isDeclaredAdult: true, isHouseholdLead: true, ...lead } },
        },
    });
    return household.id;
}
