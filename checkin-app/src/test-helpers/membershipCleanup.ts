import type { Prisma, PrismaClient } from "@/generated/prisma/client";

type ProcessCleanupClient = Pick<PrismaClient, "membershipPayment" | "paymentPlanRequest" | "orgMembershipProcess">;

/**
 * Deletes the processes `args.where` matches, after the payment and plan-request rows
 * that name them and would otherwise refuse the delete. Pass `fixtureClient`.
 */
export async function deleteProcessesWithDependents(client: ProcessCleanupClient, args: { where: Prisma.OrgMembershipProcessWhereInput }) {
    await client.membershipPayment.deleteMany({ where: { process: args.where } });
    await client.paymentPlanRequest.deleteMany({ where: { process: args.where } });
    return client.orgMembershipProcess.deleteMany(args);
}

/**
 * Deletes the memberships `where` matches, after their processes and the rows that
 * name either and would otherwise refuse the delete. Pass `fixtureClient`.
 */
export async function deleteMembershipsWithDependents(
    client: ProcessCleanupClient & Pick<PrismaClient, "signingRequest" | "orgMembership">,
    where: Prisma.OrgMembershipWhereInput,
) {
    await deleteProcessesWithDependents(client, { where: { orgMembership: where } });
    await client.signingRequest.deleteMany({ where: { orgMembership: where } });
    return client.orgMembership.deleteMany({ where });
}
