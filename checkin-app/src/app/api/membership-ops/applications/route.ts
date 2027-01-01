import type { OrgMembershipProcess, Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { handler } from "@/security/handler";
import { openProcess } from "@/lib/membership/lifecycle";
import { recordedBlockFrom } from "@/lib/membership/checkGate";
import { rejectionHistory } from "@/lib/membership/checkStanding";
import { ownHouseholdProcesses } from "@/lib/membership/ownHouseholdReviews";
import { isNotRenewingRenewal } from "@/lib/membership/notRenewing";
import { lastWrongPersonClose } from "@/lib/membership/rules/checkReviewReset";

export const dynamic = "force-dynamic";

// A household's leads name it when it has no name, and are the subjects a board force-approve picks from.
const householdSelect = {
    name: true,
    householdMembers: { select: { id: true, name: true, email: true, isHouseholdLead: true } },
} as const;

const membershipStatusSelect = { orgMembership: { select: { status: true } } } as const;

type ProcessFacts = Pick<OrgMembershipProcess, "id" | "kind" | "status">;
type AuditRow = { affectedEntityId: number; oldData: Prisma.JsonValue | null; newData: Prisma.JsonValue | null };

const isBlockedApplication = (p: ProcessFacts) => p.kind !== "PERSON_BG" && p.status === "BLOCKED";

/** The audit rows of the processes whose facts come from them, by process, oldest first. */
async function auditRowsByProcess(processes: readonly ProcessFacts[]): Promise<Map<number, AuditRow[]>> {
    const byProcess = new Map<number, AuditRow[]>();
    const ids = processes.filter((p) => p.kind === "PERSON_BG" || isBlockedApplication(p)).map((p) => p.id);
    if (!ids.length) return byProcess;
    const rows = await prisma.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: ids } },
        orderBy: { id: "asc" },
        select: { affectedEntityId: true, oldData: true, newData: true },
    });
    for (const row of rows) {
        const own = byProcess.get(row.affectedEntityId);
        if (own) own.push(row);
        else byProcess.set(row.affectedEntityId, [row]);
    }
    return byProcess;
}

/** What a row's audit history says about which Board actions the server takes on it. */
function auditFacts(p: ProcessFacts, oldestFirst: readonly AuditRow[]) {
    const isReview = p.kind === "PERSON_BG";
    const newestFirst = [...oldestFirst].reverse();
    const { sentBack, heldRejection } = rejectionHistory(isReview ? oldestFirst : []);
    return {
        closedAsWrongPerson: isReview && p.status === "ARCHIVED" && lastWrongPersonClose(newestFirst) !== null,
        blockedByCheckReview: isBlockedApplication(p) && recordedBlockFrom(newestFirst) !== null,
        holdsRejection: sentBack || heldRejection,
    };
}

/**
 * GET /api/membership-ops/applications — in-flight membership applications for the board.
 * Every open process, with its household (or, for a per-person process,
 * its subject person and the household it was requested for) + external-phase flags.
 *
 * Field visibility is governed by the security registry (isSysadmin/board get the
 * full applicant PII; anyone else admitted would be stripped to public). The bag
 * is keyed by the model name so the stripper can classify it; the 'processes'
 * envelope preserves the response shape consumers expect.
 *
 * The check reviews of the viewer's own household are left out (ownHouseholdProcesses).
 *
 * ?archived=1 flips to the board's recovery view: only ARCHIVED rows, so a
 * wrongly-archived application can be found and restored (unarchive route).
 *
 * Each row carries `notRenewing`: true for a renewal opened for the year its
 * household has said it won't renew into. And `boardRecordedSignature`: true
 * when the Board recorded its signature by hand. Three more come from its audit
 * history: `closedAsWrongPerson`, `blockedByCheckReview` and `holdsRejection`.
 */
export const GET = handler("GET /api/membership-ops/applications", async ({ req, auth }) => {
    const archived = new URL(req.url).searchParams.get("archived") === "1";
    const own = await ownHouseholdProcesses(prisma, auth.type === "session" ? auth.user.id : null);
    const processes = await prisma.orgMembershipProcess.findMany({
        where: { AND: [archived ? { status: "ARCHIVED" } : openProcess.where, { id: { notIn: own.reviews } }] },
        orderBy: { createdAt: "desc" },
        select: {
            id: true,
            kind: true,
            status: true,
            createdAt: true,
            zohoEnvelopeId: true,
            contractSignedAt: true,
            signatureSource: true,
            bgConsentAt: true,
            bgClearedAt: true,
            paidAt: true,
            membershipYear: true,
            attestations: { select: { id: true, result: true, subjectPersonId: true, isMarkedVolunteerFamily: true } },
            requestedForHouseholdId: true,
            requestedForHousehold: { select: { ...householdSelect, ...membershipStatusSelect } },
            subjectPerson: { select: { id: true, name: true, householdId: true, household: { select: membershipStatusSelect } } },
            orgMembership: {
                select: {
                    householdId: true,
                    status: true,
                    isVolunteerFamily: true,
                    household: { select: householdSelect },
                },
            },
        },
    });

    const noted = await prisma.orgMembership.findMany({
        where: { notRenewingYear: { not: null } },
        select: { householdId: true, notRenewingYear: true },
    });
    const notedYearOf = new Map(noted.map((m) => [m.householdId, m.notRenewingYear]));

    const auditRows = await auditRowsByProcess(processes);

    const rows = processes.map(({ signatureSource, ...p }) => ({
        ...p,
        boardRecordedSignature: signatureSource === "BOARD_RECORDED",
        ...auditFacts(p, auditRows.get(p.id) ?? []),
        notRenewing: !!p.orgMembership
            && isNotRenewingRenewal(p, notedYearOf.get(p.orgMembership.householdId) ?? null),
    }));
    return { MembershipApplicationRow: rows };
});
