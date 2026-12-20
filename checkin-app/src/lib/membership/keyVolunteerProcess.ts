import type { CloseReason } from "@/generated/prisma/client";
import type { DbClient, TxClient } from "@/lib/db-client";
import type { AuditActor } from "@/lib/auditActor";
import { fromWhere } from "@/lib/membership/lifecycle";
import { agreementMinimum, currentAgreementVersion } from "@/lib/membership/agreementVersions";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";

/**
 * The Key Volunteer Agreement (KVA) process rows: which version is current,
 * whether a person has signed it, and opening or closing a person's agreement.
 * Database-only, so `lib/roles.ts` can call it inside a role write. The signing
 * flow lives in `keyVolunteer.ts`.
 */

export const KVA_KIND = "KEY_VOLUNTEER_AGREEMENT" as const;

/** The version a database with no adopted KVA (a freshly seeded local one) opens and counts at. */
const KVA_VERSION_UNADOPTED = 2;

/**
 * The adopted version and the minimum in force, which a Board raise without a new file
 * may have set.
 */
async function adoptedKva(db: DbClient): Promise<{ version: number; minimumVersion: number }> {
    const adopted = await currentAgreementVersion(db, "KEY_VOLUNTEER");
    if (adopted) return { version: adopted.version, minimumVersion: (await agreementMinimum(db, "KEY_VOLUNTEER")) ?? adopted.minimumVersion };
    return { version: KVA_VERSION_UNADOPTED, minimumVersion: KVA_VERSION_UNADOPTED };
}

/** The current version: the one a new agreement opens at. */
export async function currentKvaVersion(db: DbClient): Promise<number> {
    return (await adoptedKva(db)).version;
}

/** The lowest version whose signature counts. */
export async function kvaMinimumVersion(db: DbClient): Promise<number> {
    return (await adoptedKva(db)).minimumVersion;
}

/** The person's agreement signed at the minimum version or later, if any. */
export async function findSignedCurrentKva(db: DbClient, personId: number): Promise<{ id: number } | null> {
    const minimum = await kvaMinimumVersion(db);
    return db.orgMembershipProcess.findFirst({
        where: { kind: KVA_KIND, subjectPersonId: personId, status: "ACTIVE", agreementVersion: { gte: minimum } },
        select: { id: true },
    });
}

/** True when the person holds a signed agreement that counts: at the minimum version or later. */
export async function hasSignedCurrentKva(db: DbClient, personId: number): Promise<boolean> {
    return (await findSignedCurrentKva(db, personId)) !== null;
}

/** The person's open, unsigned agreement, newest first. */
export function findOpenKva(db: DbClient, personId: number) {
    return db.orgMembershipProcess.findFirst({
        where: { kind: KVA_KIND, subjectPersonId: personId, ...fromWhere("PENDING_EXTERNAL_ACTION") },
        orderBy: { id: "desc" },
    });
}

/**
 * Opens an agreement at the current version unless the person already has one
 * open or a signature that counts. Creates no Zoho request: that waits
 * for the person's first click on "Sign", because each request costs money.
 */
export async function openKvaIfNeeded(tx: TxClient, personId: number, actor: AuditActor) {
    if (await findOpenKva(tx, personId)) return null;
    if (await hasSignedCurrentKva(tx, personId)) return null;
    return createKva(tx, personId, await currentKvaVersion(tx), actor);
}

/** Inserts an open agreement at `version`, with its audit row. */
export async function createKva(tx: TxClient, personId: number, version: number, actor: AuditActor) {
    const created = await tx.orgMembershipProcess.create({
        data: {
            kind: KVA_KIND,
            subjectPersonId: personId,
            orgMembershipId: null,
            status: "PENDING_EXTERNAL_ACTION",
            agreementVersion: version,
        },
    });
    await copySigningToRequests(tx, [created.id]);
    await tx.auditLog.create({
        data: {
            ...actor,
            action: "CREATE",
            tableName: "OrgMembershipProcess",
            affectedEntityId: created.id,
            newData: { kind: KVA_KIND, status: "PENDING_EXTERNAL_ACTION", subjectPersonId: personId, agreementVersion: version },
        },
    });
    return created;
}

/**
 * Archives open, unsigned agreements matching `where`, one audit row each.
 * Returns the Zoho request ids they carried, for the caller to recall after
 * its transaction commits. An archived process never matches the Zoho webhook,
 * so a signature that lands before the recall changes nothing.
 */
export async function archiveOpenKvas(
    tx: TxClient,
    where: { subjectPersonId?: number; agreementVersion?: { lt: number } },
    actor: AuditActor,
    reason: string,
    closeReason: CloseReason,
): Promise<string[]> {
    const open = await tx.orgMembershipProcess.findMany({
        where: { kind: KVA_KIND, contractSignedAt: null, ...where, ...fromWhere("PENDING_EXTERNAL_ACTION") },
        select: { id: true, zohoEnvelopeId: true },
    });
    const requestIds: string[] = [];
    for (const process of open) {
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: process.id, contractSignedAt: null, ...fromWhere("PENDING_EXTERNAL_ACTION") },
            data: { status: "ARCHIVED", archivedFromStatus: "PENDING_EXTERNAL_ACTION", stageEnteredAt: now, archivedAt: now },
        });
        if (count !== 1) continue;
        await copySigningToRequests(tx, [process.id], closeReason);
        await tx.auditLog.create({
            data: {
                ...actor,
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: process.id,
                oldData: { status: "PENDING_EXTERNAL_ACTION" },
                newData: { status: "ARCHIVED", reason },
            },
        });
        if (process.zohoEnvelopeId) requestIds.push(process.zohoEnvelopeId);
    }
    return requestIds;
}
