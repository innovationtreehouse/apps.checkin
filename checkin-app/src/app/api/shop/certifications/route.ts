import { NextResponse } from "next/server";
import { ServiceError } from "@checkin/component-kit";
import { withAuth } from "@/lib/auth";
import { handler, forbidden, unauthorized } from "@/security/handler";
import { Prisma, ToolLevel, type ToolStatus } from '@/generated/prisma/client';
import prisma from "@/lib/prisma";
import type { SealedTx } from "@/lib/lifecycle/sealed";
import { logBackendError } from "@/lib/logger";
import { enqueueCertifierChange } from "@/lib/changeNotices";
import { deliverOutbox } from "@/lib/emailOutbox";
import { apiError } from "@/lib/api-response";
import { ACTIVE_ORG_MEMBER_PERSON_WHERE, isActiveOrgMember } from "@/lib/orgMembership";
import { orgToday } from "@/lib/appSettings";
import { emailAfterAssignment, gatePositionCheck } from "@/lib/membership/positionCheck";
import { LAST_CERTIFIER_CODE } from "@/lib/shop/lastCertifierCode";
import { assertMayTakePosition } from "@/lib/person/positionEligibility";
import { refuseSelfGrant, SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";
import { hasKnownAge } from "@/lib/programAge";
import { calculateAge } from "@/lib/time";

const CERTIFIER_LEVEL = ToolLevel.MAY_CERTIFY_OTHERS;
const NOT_A_CERTIFIER_MESSAGE = "Forbidden: You are not authorized to certify users on this tool";
const LAST_CERTIFIER_MESSAGE = "Nobody else can act as a certifier on this tool. Once this person is lowered, nobody can set a level below certifier on it until another certifier is named.";
const TARGET_NOT_MEMBER_MESSAGE = "Forbidden: target must belong to an active Treehouse Member household";

// Rank, lowest first; it differs from the enum's declaration order (DOF ranks above CERTIFIED).
const LEVEL_RANK: readonly ToolLevel[] = [
    ToolLevel.BASIC,
    ToolLevel.CERTIFIED,
    ToolLevel.DOF,
    ToolLevel.INSTRUCTOR,
    ToolLevel.MAY_CERTIFY_OTHERS,
];

function isLowering(from: ToolLevel | undefined, to: ToolLevel): boolean {
    return from !== undefined && LEVEL_RANK.indexOf(to) < LEVEL_RANK.indexOf(from);
}

/** Audit table for a refused change to a certifier's level, kept apart from ToolStatus edits. */
const CERTIFIER_CHANGE_REFUSAL_TABLE = "CertifierChangeRefusal";

// The columns the certification views read; a column added later stays out until selected here.
const CERT_COLUMNS = {
    personId: true,
    toolId: true,
    level: true,
    tool: { select: { id: true, name: true } },
} as const;

type CertWrite =
    | { kind: 'written'; cert: ToolStatus; emails: number[]; checkAcknowledgementId: number | null }
    | { kind: 'certifier' }
    | { kind: 'notCertifier' }
    | { kind: 'targetNotMember' }
    | { kind: 'conflict' };

async function callerStillCertifies(tx: SealedTx, personId: number, toolId: number): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ level: ToolLevel }[]>`SELECT level FROM "ToolStatus" WHERE "personId" = ${personId} AND "toolId" = ${toolId} FOR SHARE`;
    return row?.level === CERTIFIER_LEVEL;
}

/**
 * Whether anyone holding the certifier level on the tool can set levels on it: a member of an active
 * household, or a sysadmin or Board member whose household isn't denied. The tool's row lock makes two
 * people lowering its last two certifiers take turns, so the second counts after the first commits.
 */
async function toolHasWorkingCertifier(tx: SealedTx, toolId: number): Promise<boolean> {
    await tx.$queryRaw`SELECT id FROM "Tool" WHERE id = ${toolId} FOR NO KEY UPDATE`;
    const working = await tx.toolStatus.count({
        where: {
            toolId,
            level: CERTIFIER_LEVEL,
            person: {
                OR: [
                    ACTIVE_ORG_MEMBER_PERSON_WHERE,
                    { roles: { some: { role: { in: ['SYSADMIN', 'BOARD'] } } }, NOT: { household: { orgMembership: { status: 'DENIED' } } } },
                ],
            },
        },
    });
    return working > 0;
}

const CERTIFIER_MIN_AGE = 21;
const UNDER_CERTIFIER_AGE_MESSAGE = `A certifier must be at least ${CERTIFIER_MIN_AGE}, so this person can't be made one.`;
const CERTIFIER_AGE_NEEDED_MESSAGE = "This person needs a birth date on file before they can be made a certifier. A lead of their household can add it, or mark them over 25 if they are.";

/** Refuses anyone not known to be of certifier age on `today`, an org calendar day. An over-25 declaration counts; a date of birth on file outranks it. */
async function assertCertifierAge(tx: SealedTx, personId: number, today: Date): Promise<void> {
    const person = await tx.person.findUnique({ where: { id: personId }, select: { dateOfBirth: true, isDeclaredAdult: true } });
    if (!person || !hasKnownAge(person)) throw new ServiceError(409, CERTIFIER_AGE_NEEDED_MESSAGE);
    if (person.dateOfBirth && calculateAge(person.dateOfBirth, today) < CERTIFIER_MIN_AGE) {
        throw new ServiceError(409, UNDER_CERTIFIER_AGE_MESSAGE);
    }
}

function isToolLevel(value: unknown): value is ToolLevel {
    return typeof value === 'string' && (Object.values(ToolLevel) as string[]).includes(value);
}

// Cert status is PUBLIC BY DESIGN — certifications are physically posted in the
// shop. This route runs on the @/security handler() runtime so that intent is
// DECLARED in the registry, not hand-rolled: admission is 'authenticated' (a
// logged-in member; denied households fail closed at authenticateRequest), and
// the registry view — not this query — gates fields. We select only {id, name} (no client needs email), but
// the registry declares person email as staff-only (everyones:pii) so the
// stripper would gate it if ever added. This is declared policy, so an audit
// reading the endpoint as an IDOR is a false positive.
export const GET = handler('GET /api/shop/certifications', async ({ req, auth }) => {
    if (auth.type !== 'session') throw unauthorized(); // unreachable: admission gates non-sessions
    const user = auth.user;

    const { searchParams } = new URL(req.url);
    const personIdParam = searchParams.get('personId');
    const toolIdParam = searchParams.get('toolId');
    const allParam = searchParams.get('all');

    // "All Assignments" ops grid — certifiers/keyholders/admins only. NOT a
    // confidentiality boundary (the data is public-by-design); an ops-surface
    // gate. It is inline because the registry
    // authorize grammar can't express "holds a MAY_CERTIFY_OTHERS on any tool".
    if (allParam === 'true') {
        const hasCertifierAuth = (user.toolStatuses ?? []).some(ts => ts.level === 'MAY_CERTIFY_OTHERS');
        const isAuthorized = user.isSysadmin || user.isBoardMember || user.isKeyholder || hasCertifierAuth;
        if (!isAuthorized) throw forbidden();
        const certifications = await prisma.toolStatus.findMany({
            orderBy: [{ tool: { name: 'asc' } }, { person: { name: 'asc' } }],
            select: { ...CERT_COLUMNS, person: { select: { id: true, name: true } } },
        });
        return { ToolStatus: certifications };
    }

    const targetUserId = personIdParam ? parseInt(personIdParam, 10) : user.id;
    const whereClause = toolIdParam
        ? { toolId: parseInt(toolIdParam, 10) }
        : { personId: targetUserId };

    const certifications = await prisma.toolStatus.findMany({
        where: whereClause,
        select: {
            ...CERT_COLUMNS,
            person: toolIdParam ? { select: { id: true, name: true } } : false,
        },
    });

    return { ToolStatus: certifications };
});

// withAuth funnels the denied-household check at admission. Levels below
// certifier need the caller to hold the certifier level on the tool; the
// certifier level itself, and a certifier's level, stay with the Board.
export const POST = withAuth({}, async (req, auth) => {
    const session = { user: auth.user };

    try {
        const body = await req.json();
        const { personId, toolId, level, acknowledgeCheck, acknowledgeLastCertifier } = body;

        if (!personId || !toolId || !level) {
            return apiError("Missing required fields", 400);
        }

        if (!isToolLevel(level)) {
            return apiError("Invalid certification level", 400);
        }

        const currentUserId = session.user.id;
        const isSysAdminOrBoard = hasAnyRole(session.user, SYSADMIN_OR_BOARD);
        const tId = parseInt(toolId, 10);
        const pId = parseInt(personId, 10);

        const callerStatus = await prisma.toolStatus.findUnique({
            where: { personId_toolId: { personId: currentUserId, toolId: tId } },
            select: { level: true },
        });
        const isToolCertifier = callerStatus?.level === CERTIFIER_LEVEL;

        if (!isToolCertifier && !isSysAdminOrBoard) {
            return apiError(NOT_A_CERTIFIER_MESSAGE, 403);
        }

        // Only sysadmins/board may promote a user to MAY_CERTIFY_OTHERS; a tool
        // certifier sets the levels below it and cannot mint new certifiers.
        if (level === CERTIFIER_LEVEL && !isSysAdminOrBoard) {
            return apiError("Forbidden: Only admins and board members can grant the Certifier level", 403);
        }

        const target = await prisma.person.findUnique({ where: { id: pId }, select: { householdId: true } });
        if (await refuseSelfGrant(prisma, currentUserId, { personId: pId, householdId: target?.householdId ?? null }, {
            table: "ToolStatus",
            attempted: { toolId: tId, level },
        })) {
            return apiError(`Forbidden: ${SELF_GRANT_REFUSAL_MESSAGE}`, 403);
        }

        // The actor must belong to an active member family; sysadmin/board are exempt (system-level role).
        if (!isSysAdminOrBoard && !(await isActiveOrgMember(currentUserId))) {
            return apiError("Forbidden: certifier must belong to an active Treehouse Member household", 403);
        }
        const targetIsActiveMember = await isActiveOrgMember(pId);

        const today = await orgToday();

        const outcome = await prisma.$transaction(async (tx): Promise<CertWrite> => {
            const currentStatus = await tx.toolStatus.findUnique({
                where: { personId_toolId: { personId: pId, toolId: tId } }
            });

            // Lowering a level is allowed whatever the target's household standing; raising or a first level is not.
            if (!targetIsActiveMember && !isLowering(currentStatus?.level, level)) {
                return { kind: 'targetNotMember' };
            }

            if (currentStatus?.level === CERTIFIER_LEVEL && !session.user.isBoardMember) {
                await tx.auditLog.create({
                    data: {
                        actorId: currentUserId,
                        action: 'EDIT',
                        tableName: CERTIFIER_CHANGE_REFUSAL_TABLE,
                        affectedEntityId: pId,
                        secondaryAffectedEntity: tId,
                        oldData: currentStatus,
                        newData: { reason: 'target_is_certifier', attempted: { level } },
                    }
                });
                return { kind: 'certifier' };
            }

            // A level below certifier on a non-certifier is set only by a certifier on this tool;
            // the Board's demotion of a certifier is the one write that reaches here without it.
            // The caller's level is re-read under a row lock so a concurrent demotion of the caller
            // either commits first and refuses this write, or waits for it.
            if (level !== CERTIFIER_LEVEL && currentStatus?.level !== CERTIFIER_LEVEL
                && !(isToolCertifier && await callerStillCertifies(tx, currentUserId, tId))) {
                return { kind: 'notCertifier' };
            }

            // Compare-and-set on the level read above, so a concurrent change
            // (e.g. the target being made a certifier) can't be overwritten.
            if (currentStatus) {
                const { count } = await tx.toolStatus.updateMany({
                    where: { personId: pId, toolId: tId, level: currentStatus.level },
                    data: { level },
                });
                if (count === 0) return { kind: 'conflict' };
            } else {
                const { count } = await tx.toolStatus.createMany({
                    data: { personId: pId, toolId: tId, level },
                    skipDuplicates: true,
                });
                if (count === 0) return { kind: 'conflict' };
            }
            const cert = await tx.toolStatus.findUniqueOrThrow({
                where: { personId_toolId: { personId: pId, toolId: tId } }
            });

            const audit = await tx.auditLog.create({
                data: {
                    actorId: currentUserId,
                    action: currentStatus ? 'EDIT' : 'CREATE',
                    tableName: 'ToolStatus',
                    affectedEntityId: pId,
                    secondaryAffectedEntity: tId,
                    oldData: currentStatus ?? Prisma.JsonNull,
                    newData: cert
                }
            });

            const isCertifier = level === CERTIFIER_LEVEL;
            if (isCertifier === (currentStatus?.level === CERTIFIER_LEVEL)) return { kind: 'written', cert, emails: [], checkAcknowledgementId: null };

            // A refusal, or a warning not yet acknowledged, throws, which rolls the write back.
            let checkAcknowledgementId: number | null = null;
            if (isCertifier) {
                await assertCertifierAge(tx, pId, today);
                await assertMayTakePosition(tx, pId);
                checkAcknowledgementId = await gatePositionCheck(tx, { personId: pId, position: 'TOOL_CERTIFIER', actorId: currentUserId, acknowledged: acknowledgeCheck === true, today });
            } else if (acknowledgeLastCertifier !== true && !(await toolHasWorkingCertifier(tx, tId))) {
                throw new ServiceError(409, LAST_CERTIFIER_MESSAGE, LAST_CERTIFIER_CODE);
            }

            const { name: toolName } = await tx.tool.findUniqueOrThrow({ where: { id: tId }, select: { name: true } });
            return { kind: 'written', cert, emails: [await enqueueCertifierChange(tx, toolName, pId, isCertifier, audit.id)], checkAcknowledgementId };
        });

        if (outcome.kind === 'certifier') {
            return apiError("Forbidden: Only the Board can change the level of a certifier", 403);
        }
        if (outcome.kind === 'targetNotMember') {
            return apiError(TARGET_NOT_MEMBER_MESSAGE, 403);
        }
        if (outcome.kind === 'notCertifier') {
            return apiError(NOT_A_CERTIFIER_MESSAGE, 403);
        }
        if (outcome.kind === 'conflict') {
            return apiError("This certification changed while you were editing it. Reload and try again.", 409);
        }
        const upsertedCert = outcome.cert;

        await emailAfterAssignment(outcome.checkAcknowledgementId === null ? [] : [outcome.checkAcknowledgementId], currentUserId);
        await deliverOutbox(outcome.emails);
        return NextResponse.json({ success: true, certification: upsertedCert });
    } catch (error: unknown) {
        if (error instanceof ServiceError) {
            return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
        }
        await logBackendError(error, "POST /api/shop/certifications");
        return apiError("Failed to upsert certification", 500);
    }
});
