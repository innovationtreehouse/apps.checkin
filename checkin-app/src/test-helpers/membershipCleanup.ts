import type { Prisma, PrismaClient } from "@/generated/prisma/client";

/**
 * Deletes the memberships `where` matches, after the rows that name them and would
 * otherwise refuse the delete. A suite deletes the memberships' processes first.
 * Pass `fixtureClient`.
 */
export async function deleteMembershipsWithDependents(client: Pick<PrismaClient, "signingRequest" | "orgMembership">, where: Prisma.OrgMembershipWhereInput) {
    await client.signingRequest.deleteMany({ where: { orgMembership: where } });
    return client.orgMembership.deleteMany({ where });
}
