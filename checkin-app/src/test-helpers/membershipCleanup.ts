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

/**
 * Deletes the people `where` matches, after the rows that name them as subject and would
 * otherwise refuse the delete: their processes, those processes' attestations and
 * dependents, and their signing requests. Pass `fixtureClient`.
 */
export async function deletePeopleWithDependents(
    client: ProcessCleanupClient & Pick<PrismaClient, "signingRequest" | "person" | "backgroundCheckAttestation">,
    where: Prisma.PersonWhereInput,
) {
    const owned: Prisma.OrgMembershipProcessWhereInput = { subjectPerson: where };
    await client.backgroundCheckAttestation.deleteMany({ where: { process: owned } });
    await deleteProcessesWithDependents(client, { where: owned });
    await client.signingRequest.deleteMany({ where: { subjectPerson: where } });
    return client.person.deleteMany({ where });
}
