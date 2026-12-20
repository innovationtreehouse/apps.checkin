import type { CloseReason, OrgMembershipProcessKind, Prisma, SigningRequest } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import { logger } from "@/lib/logger";
import { recordAudit, systemActor } from "@/lib/auditActor";
import { healOwners, lockHealOwner, type HealOwner } from "@/lib/membership/healOwners";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";
import { LEAD_CLOSE_ACTOR, latestCloses, scanSigningDrift, type CloseAudit, type SigningFinding } from "@/lib/membership/signingDrift";
import { RECONCILE_ACTOR } from "@/lib/membership/trackDrift";
import type { SigningDriftClass } from "@/lib/lifecycleDriftClasses";

/*
 * Heals the signing requests the drift report finds out of step with their agreement or
 * application row, by copying the row again through the signing copier. The copier also
 * closes the household's held re-sign requests once nothing holds them. Ownerless
 * requests, Board-defaulted closes and held re-signs are left for the Board.
 */

const ACTOR = systemActor(RECONCILE_ACTOR);
const HEALED: SigningDriftClass = "signing-request-disagrees";
const PER_PERSON_KINDS: readonly OrgMembershipProcessKind[] = ["PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT"];
const AGREEMENT_KINDS: readonly OrgMembershipProcessKind[] = [...PER_PERSON_KINDS, "MEMBERSHIP_RESIGN"];
const MERGE_REASONS = [
    "open Key Volunteer agreement superseded by a signed current one on participant merge",
    "duplicate Key Volunteer agreement resolved by participant merge",
];

/** Why an agreement closed, from the audit row of its latest close, by the signing table's backfill mapping. */
export function auditedCloseReason(close: CloseAudit | null): CloseReason {
    const reason = close?.reason ?? "";
    if (reason === "Key Volunteer role removed") return "RECALL";
    if ((reason.startsWith("Household application ") && reason.endsWith(" signed")) || reason.includes(" adopted with minimum ") || reason.includes(" minimum changed to ")) return "SUPERSEDED";
    if (MERGE_REASONS.includes(reason)) return "MERGE";
    if (close?.actorSystem === LEAD_CLOSE_ACTOR) return "LEAD";
    if (reason.startsWith("closed unsigned at the end of ")) return "YEAR_ENDED";
    return "BOARD";
}

export type SigningHealSummary = {
    /** Rows healed, by the class each heal fixed. */
    healed: Partial<Record<SigningDriftClass, number>>;
    /** The findings of each owner whose heal threw: left as they were, for Problems. */
    failed: SigningFinding[];
};

/**
 * Heals every request that disagrees with its row, one owner per transaction. One that
 * throws is logged and returned in `failed`; the rest carry on.
 */
export async function healSigningDrift(now: Date = new Date()): Promise<SigningHealSummary> {
    const flagged = (await scanSigningDrift(prisma, now)).filter((f) => f.cls === HEALED);
    const summary: SigningHealSummary = { healed: {}, failed: [] };
    for (const owner of await healOwners(flagged.map((f) => f.processId))) {
        try {
            const healed = await healOwner(owner, now);
            if (healed > 0) summary.healed[HEALED] = (summary.healed[HEALED] ?? 0) + healed;
        } catch (error) {
            logger.error(`[lifecycle-reconcile] signing heal failed for processes ${owner.processIds.join(", ")}:`, error);
            summary.failed.push(...flagged.filter((f) => owner.processIds.includes(f.processId)));
        }
    }
    return summary;
}

type RequestSnapshot = Map<number, SigningRequest>;

/** Re-copies one owner's disagreeing rows, auditing each request the copy changed, and returns how many rows it healed. */
async function healOwner(owner: HealOwner, now: Date): Promise<number> {
    return prisma.$transaction(async (tx) => {
        const { ids } = await lockHealOwner(tx, owner);
        // Re-read under the locks: only what the report still finds is healed.
        const due = (await scanSigningDrift(tx, now, ids)).filter((f) => f.cls === HEALED).map((f) => f.processId);
        if (due.length === 0) return 0;

        const rows = await tx.orgMembershipProcess.findMany({
            where: { id: { in: due } },
            select: { id: true, kind: true, status: true, subjectPersonId: true, signingRequestId: true },
            orderBy: { id: "asc" },
        });
        const copied = rows.filter((r) => !(PER_PERSON_KINDS.includes(r.kind) && r.subjectPersonId === null));
        const closes = await latestCloses(tx, copied.filter((r) => AGREEMENT_KINDS.includes(r.kind) && r.status === "ARCHIVED").map((r) => r.id));

        const before = await ownerRequests(tx, ids);
        for (const row of copied) {
            const closesRequest = AGREEMENT_KINDS.includes(row.kind) && row.status === "ARCHIVED" && !before.get(row.id)?.archivedAt;
            await copySigningToRequests(tx, [row.id], closesRequest ? auditedCloseReason(closes.get(row.id) ?? null) : undefined);
        }
        const after = await ownerRequests(tx, ids);
        await auditChanges(tx, before, after);

        const left = new Set((await scanSigningDrift(tx, now, ids)).filter((f) => f.cls === HEALED).map((f) => f.processId));
        return copied.filter((r) => !left.has(r.id)).length;
    });
}

/** The requests of the owner's rows: each agreement's own, and each application's linked one. */
async function ownerRequests(tx: TxClient, processIds: number[]): Promise<RequestSnapshot> {
    const rows = await tx.orgMembershipProcess.findMany({ where: { id: { in: processIds } }, select: { id: true, kind: true, signingRequestId: true } });
    const requestIds = rows.flatMap((r) => (AGREEMENT_KINDS.includes(r.kind) ? [r.id] : r.signingRequestId === null ? [] : [r.signingRequestId]));
    const requests = await tx.signingRequest.findMany({ where: { id: { in: requestIds } } });
    return new Map(requests.map((r) => [r.id, r]));
}

const AUDITED: readonly (keyof SigningRequest)[] = [
    "document", "orgMembershipId", "subjectPersonId", "agreementVersion", "agreementSha256", "zohoEnvelopeId", "zohoActionId",
    "zohoClaimedAt", "claimedById", "contractSignedAt", "signedById", "signatureSource", "archivedAt", "archivedReason",
];

type JsonRecord = Record<string, Prisma.InputJsonValue | null>;

function jsonOf(value: SigningRequest[keyof SigningRequest]): Prisma.InputJsonValue | null {
    return value instanceof Date ? value.toISOString() : value;
}

/** One audit row per request the heal created or changed, naming the columns it wrote. */
async function auditChanges(tx: TxClient, before: RequestSnapshot, after: RequestSnapshot): Promise<void> {
    for (const [id, request] of after) {
        const was = before.get(id);
        const oldData: JsonRecord = {};
        const newData: JsonRecord = {};
        for (const column of AUDITED) {
            const from = was === undefined ? null : jsonOf(was[column]);
            const to = jsonOf(request[column]);
            if (from === to) continue;
            oldData[column] = from;
            newData[column] = to;
        }
        if (Object.keys(newData).length === 0) continue;
        await recordAudit(tx, ACTOR, {
            action: was === undefined ? "CREATE" : "EDIT",
            tableName: "SigningRequest",
            affectedEntityId: id,
            ...(was === undefined ? {} : { oldData }),
            newData: { ...newData, healed: [HEALED] },
        });
    }
}
