import prisma from "@/lib/prisma";
import { ServiceError } from "@checkin/component-kit";
import { orgToday } from "@/lib/appSettings";
import { personActor, recordAudit } from "@/lib/auditActor";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { isLeaderAgeEligible } from "@/lib/programAge";
import { refuseSelfGrant, SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { openPersonAgreementOnEngage } from "@/lib/membership/personAgreementTriggers";
import { programLeaderIneligibility } from "@/lib/programs/leaderEligibility";

const PERSON_SELECT = { id: true, name: true, email: true } as const;

export type AdministratorRow = { programId: number; personId: number; person: { id: number; name: string | null; email: string | null } };

/** The program's administrators, by name. */
export async function listAdministrators(programId: number): Promise<AdministratorRow[]> {
    if (!(await prisma.program.findUnique({ where: { id: programId }, select: { id: true } }))) throw new ServiceError(404, "Program not found");
    return prisma.programAdministrator.findMany({
        where: { programId },
        select: { programId: true, personId: true, person: { select: PERSON_SELECT } },
        orderBy: [{ person: { name: "asc" } }, { personId: "asc" }],
    });
}

/**
 * Appoint an administrator. They meet a program leader's requirements, checked by
 * the leader-eligibility code: at least 23, an active member, a current clearance.
 */
export async function appointAdministrator(programId: number, personId: number, actorId: number): Promise<AdministratorRow> {
    const program = await prisma.program.findUnique({ where: { id: programId }, select: { appliesToYear: true, phase: true } });
    if (!program) throw new ServiceError(404, "Program not found");
    if (program.phase === "FINISHED") throw new ServiceError(409, "This program has ended, so it takes no new administrators.");
    const person = await prisma.person.findUnique({
        where: { id: personId },
        select: { dateOfBirth: true, isDeclaredAdult: true, householdId: true, lastBackgroundCheck: true },
    });
    if (!person) throw new ServiceError(404, "Person not found");
    if (!isLeaderAgeEligible(person, await orgToday())) throw new ServiceError(400, "A program administrator must be at least 23 years old");
    const ineligible = await programLeaderIneligibility(personId, person, program.appliesToYear, "A program administrator");
    if (ineligible) throw new ServiceError(400, ineligible);
    if (await refuseSelfGrant(prisma, actorId, { personId, householdId: person.householdId }, { table: "ProgramAdministrator", attempted: { programId } })) {
        throw new ServiceError(403, SELF_GRANT_REFUSAL_MESSAGE);
    }

    let row: AdministratorRow;
    try {
        row = await prisma.$transaction(async (tx) => {
            await lockLiveHouseholdsOf(tx, [personId]);
            const created = await tx.programAdministrator.create({
                data: { programId, personId },
                select: { programId: true, personId: true, person: { select: PERSON_SELECT } },
            });
            await recordAudit(tx, personActor(actorId), {
                action: "CREATE",
                tableName: "ProgramAdministrator",
                affectedEntityId: personId,
                secondaryAffectedEntity: programId,
                newData: { programId, personId },
            });
            return created;
        });
    } catch (e) {
        if (isPrismaError(e, "P2002")) throw new ServiceError(409, "This person already administers this program.");
        throw e;
    }
    await openPersonAgreementOnEngage(personId);
    return row;
}

/** Remove an administrator. */
export async function removeAdministrator(programId: number, personId: number, actorId: number): Promise<void> {
    try {
        await prisma.$transaction(async (tx) => {
            await tx.programAdministrator.delete({ where: { programId_personId: { programId, personId } } });
            await recordAudit(tx, personActor(actorId), {
                action: "DELETE",
                tableName: "ProgramAdministrator",
                affectedEntityId: personId,
                secondaryAffectedEntity: programId,
                oldData: { programId, personId },
            });
        });
    } catch (e) {
        if (isPrismaError(e, "P2025")) throw new ServiceError(404, "This person does not administer this program.");
        throw e;
    }
}
