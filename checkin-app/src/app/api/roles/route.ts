import { orgToday } from "@/lib/appSettings";
import { logger } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { ApiResponseError, badRequest, forbidden, handler, notFound } from "@/security/handler";
import {
    FLAG_TO_KIND,
    ROLE_FLAGS,
    type RoleFlag,
    rolesToFlags,
    setRoleFlag,
    orderRoleChanges,
    RoleMatrixError,
    LastBoardMemberError,
    DeniedHouseholdBoardError,
    OwnHouseholdRoleError,
    KeyVolunteerAgreementRequiredError,
    KeyVolunteerRemovalOrderError,
    assertNotOwnHousehold,
} from "@/lib/roles";
import { kvaMinimumVersion, KVA_KIND } from "@/lib/membership/keyVolunteerProcess";
import { recallSigningRequests } from "@/lib/membership/keyVolunteer";
import { emailAfterAssignment, gatePositionCheck } from "@/lib/membership/positionCheck";
import { personActor } from "@/lib/auditActor";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { isYouthPerson } from "@/lib/programAge";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { ServiceError } from "@checkin/component-kit";
import { enqueueRoleChanges, type RoleChange } from "@/lib/changeNotices";
import { deliverOutbox } from "@/lib/emailOutbox";

const PERSON_SELECT = {
    id: true,
    email: true,
    name: true,
    // Read here (not derived from `roles`) so the PATCH handler below has the
    // pre-write value for the audit log without a second query.
    canAccessStaging: true,
} as const;

/**
 * Each person's Key Volunteer Agreement standing, for the Roles screen: whether
 * they hold a signature at or above the minimum version and when, and the id of an open, unsigned
 * agreement the Board can record as signed by hand.
 */
async function kvaStandingByPerson(): Promise<Map<number, { kvaSignedCurrent: boolean; kvaSignedAt: Date | null; kvaOpenProcessId: number | null }>> {
    const minimum = await kvaMinimumVersion(prisma);
    const processes = await prisma.orgMembershipProcess.findMany({
        where: { kind: KVA_KIND, subjectPersonId: { not: null } },
        select: { id: true, subjectPersonId: true, status: true, agreementVersion: true, contractSignedAt: true },
        orderBy: { id: "asc" },
    });
    const standing = new Map<number, { kvaSignedCurrent: boolean; kvaSignedAt: Date | null; kvaOpenProcessId: number | null }>();
    for (const p of processes) {
        const personId = p.subjectPersonId!;
        const row = standing.get(personId) ?? { kvaSignedCurrent: false, kvaSignedAt: null, kvaOpenProcessId: null };
        if (p.status === "ACTIVE") {
            if ((p.agreementVersion ?? 0) >= minimum) row.kvaSignedCurrent = true;
            row.kvaSignedAt = p.contractSignedAt;
        } else if (p.status === "PENDING_EXTERNAL_ACTION") {
            row.kvaOpenProcessId = p.id;
        }
        standing.set(personId, row);
    }
    return standing;
}

export const GET = handler('GET /api/roles', async () => {
    const rows = await prisma.person.findMany({
        // A member of an archived household stays listed while they hold a role, so it can be removed.
        where: { OR: [IN_LIVE_HOUSEHOLD, { roles: { some: {} } }] },
        select: {
            id: true,
            email: true,
            name: true,
            dateOfBirth: true,
            isDeclaredAdult: true,
            ageToCome: true,
            roles: { select: { role: true } },
            // NOT one of the ROLE_FLAGS — a plain column exposed alongside them
            // (sysadmin-only settable; see the PATCH handler below).
            canAccessStaging: true,
        },
        orderBy: { name: "asc" },
    });
    const kva = await kvaStandingByPerson();
    const today = await orgToday();
    // Don't leak dob (PII); expose only a youth flag for filtering. isOperations has
    // no column, so every flag is derived through the one `roles` relation.
    const people = rows.map(({ dateOfBirth, isDeclaredAdult, ageToCome, roles, ...p }) => ({
        ...p,
        ...rolesToFlags(roles),
        isYouth: isYouthPerson({ dateOfBirth, isDeclaredAdult, ageToCome }, today),
        ...(kva.get(p.id) ?? { kvaSignedCurrent: false, kvaSignedAt: null, kvaOpenProcessId: null }),
    }));
    return { RoleHolder: people };
});

/** The refusal a role write's domain error maps to, or null for an unexpected error. */
function roleWriteRefusal(error: unknown): ApiResponseError | null {
    if (error instanceof ApiResponseError) return error;
    if (error instanceof OwnHouseholdRoleError) {
        return forbidden("You cannot change roles for yourself or anyone in your own household — someone outside your household must.");
    }
    if (error instanceof RoleMatrixError) return forbidden(error.message);
    if (error instanceof LastBoardMemberError) return new ApiResponseError(409, "Cannot remove the last board member");
    if (error instanceof KeyVolunteerAgreementRequiredError) {
        return new ApiResponseError(409, "Sign the current Key Volunteer agreement first: Board, BG reviewer and Finance are granted only to a Key Volunteer who has signed it.");
    }
    if (error instanceof KeyVolunteerRemovalOrderError) {
        return new ApiResponseError(409, "Remove Board, BG reviewer and Finance first, then the Key Volunteer role.");
    }
    if (error instanceof DeniedHouseholdBoardError) {
        return new ApiResponseError(409, "This person's household has been denied membership. Restore the household's membership before granting the board role.");
    }
    if (error instanceof ServiceError) return new ApiResponseError(error.status, error.message, error.code);
    return null;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        throw badRequest("Request body must be JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw badRequest("Request body must be a JSON object");
    return body as Record<string, unknown>;
}

export const PATCH = handler('PATCH /api/roles', async ({ req, auth }) => {
    if (auth.type !== 'session') throw forbidden();
    const actor = auth.user;
    if (!Number.isInteger(actor.id) || actor.id <= 0) throw forbidden();

    // canAccessStaging is pulled out separately: it is NOT one of the
    // PersonRole-backed ROLE_FLAGS (see lib/roles.ts) and does not go through
    // setRoleFlag's board-symmetric authority matrix. It is sysadmin-only, so
    // leaving it in `roleUpdates` would either 400 as an unknown flag or let a
    // board-only actor set it via the symmetric matrix.
    const { targetUserId, canAccessStaging, acknowledgeCheck, ...roleUpdates } = await readBody(req);

    if (!targetUserId) throw badRequest("Missing 'targetUserId'");
    if (typeof targetUserId !== "number" || !Number.isInteger(targetUserId) || targetUserId <= 0) {
        throw badRequest("'targetUserId' must be a positive integer");
    }

    const unknownKey = Object.keys(roleUpdates).find((k) => !ROLE_FLAGS.includes(k as RoleFlag));
    if (unknownKey) throw badRequest(`Unknown role flag: ${unknownKey}`);

    const requested: Partial<Record<RoleFlag, boolean>> = {};
    for (const field of ROLE_FLAGS) {
        if (roleUpdates[field] !== undefined) {
            requested[field] = Boolean(roleUpdates[field]);
        }
    }

    const settingStaging = canAccessStaging !== undefined;
    if (settingStaging && !actor.isSysadmin) throw forbidden("Only Sysadmins can modify staging access");

    if (Object.keys(requested).length === 0 && !settingStaging) throw badRequest("No valid role fields provided");

    const today = await orgToday();
    try {
        const result = await prisma.$transaction(async (tx) => {
            const target = await tx.person.findUnique({
                where: { id: targetUserId },
                select: PERSON_SELECT,
            });
            if (!target) throw notFound("No such user");

            // setRoleFlag writes one PersonRole audit row per changed flag.
            const recallRequestIds: string[] = [];
            const checkAcknowledgementIds: number[] = [];
            const roleChanges: RoleChange[] = [];
            for (const [field, on] of orderRoleChanges(requested)) {
                const written = await setRoleFlag(tx, targetUserId, field, on, actor);
                recallRequestIds.push(...written.recallRequestIds);
                if (written.auditId !== null) roleChanges.push({ personId: targetUserId, flag: field, on, changeId: written.auditId });
                if (on && written.changed) {
                    const ackId = await gatePositionCheck(tx, { personId: targetUserId, position: FLAG_TO_KIND[field], actorId: actor.id, acknowledged: acknowledgeCheck === true, today });
                    if (ackId !== null) checkAcknowledgementIds.push(ackId);
                }
            }

            // canAccessStaging is a Person column, so it is audited under tableName "Person".
            const stagingOld: Partial<Record<'canAccessStaging', boolean>> = {};
            const stagingNew: Partial<Record<'canAccessStaging', boolean>> = {};

            // Plain column write — no matrix, no mirror, no PersonRole row. Sysadmin-only
            // gate already enforced above (fail closed before any write happens).
            let canAccessStagingAfter = target.canAccessStaging;
            if (settingStaging) {
                const after = Boolean(canAccessStaging);
                if (after !== target.canAccessStaging) {
                    // setRoleFlag runs this for role flags; staging is a plain column.
                    await assertNotOwnHousehold(tx, actor.id, targetUserId);
                    if (after) await lockLiveHouseholdsOf(tx, [targetUserId]);
                    await tx.person.update({ where: { id: targetUserId }, data: { canAccessStaging: after } });
                    stagingOld.canAccessStaging = target.canAccessStaging;
                    stagingNew.canAccessStaging = after;
                }
                canAccessStagingAfter = after;
            }

            if (Object.keys(stagingNew).length > 0) {
                await tx.auditLog.create({
                    data: {
                        ...personActor(actor.id),
                        action: "EDIT",
                        tableName: "Person",
                        affectedEntityId: targetUserId,
                        oldData: stagingOld,
                        newData: stagingNew,
                    },
                });
            }

            // Post-write read for the response's full flag set (lock already held).
            const rows = await tx.personRole.findMany({
                where: { personId: targetUserId },
                select: { role: true },
            });
            return {
                recallRequestIds,
                checkAcknowledgementIds,
                emails: await enqueueRoleChanges(tx, roleChanges),
                user: {
                    id: target.id, email: target.email, name: target.name,
                    ...rolesToFlags(rows),
                    canAccessStaging: canAccessStagingAfter,
                },
            };
        });
        // isKeyholder drives the roster's keyholder count and the close logic.
        invalidateAttendanceCache();
        await recallSigningRequests(result.recallRequestIds);
        await emailAfterAssignment(result.checkAcknowledgementIds, actor.id);
        await deliverOutbox(result.emails);

        return { RoleHolder: result.user };
    } catch (error) {
        const refusal = roleWriteRefusal(error);
        if (refusal) throw refusal;
        logger.error("Error updating role:", error);
        throw error;
    }
});
