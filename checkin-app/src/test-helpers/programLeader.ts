import type { PrismaClient } from "@/generated/prisma/client";

type LeaderClient = Pick<PrismaClient, "person" | "household">;

/** An adult, in a household of their own, to lead a suite's fixture programs. Pass `fixtureClient`. */
export async function createFixtureLeader(client: LeaderClient, name: string): Promise<number> {
    return (await client.person.create({ data: { name, dateOfBirth: new Date("1980-01-01"), isHouseholdLead: true, household: { create: { name } } } })).id;
}

/** Deletes a fixture leader and their household; delete the programs they lead first. */
export async function deleteFixtureLeader(client: LeaderClient, id: number): Promise<void> {
    const { householdId } = await client.person.delete({ where: { id }, select: { householdId: true } });
    await client.household.delete({ where: { id: householdId } });
}
