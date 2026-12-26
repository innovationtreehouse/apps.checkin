import type { AgreementDocument, OrgMembershipProcessKind } from "@/generated/prisma/client";
import type { DbClient, TxClient } from "@/lib/db-client";

/**
 * Reads over the adopted versions of the membership agreement and the Key
 * Volunteer Agreement. A document's current version is its highest adopted
 * `version`. Its minimum is set by whichever came later: the current version's
 * adoption or the Board's newest minimum change.
 */

export const AGREEMENT_DOCUMENTS: readonly AgreementDocument[] = ["MEMBERSHIP", "KEY_VOLUNTEER"];

export const AGREEMENT_LABEL: Record<AgreementDocument, string> = {
    MEMBERSHIP: "Membership agreement",
    KEY_VOLUNTEER: "Key Volunteer Agreement",
};

/** The process kinds that carry a signature on each document. */
export const SIGNING_KINDS: Record<AgreementDocument, readonly OrgMembershipProcessKind[]> = {
    MEMBERSHIP: ["INITIAL", "RENEWAL", "PERSON_AGREEMENT", "MEMBERSHIP_RESIGN"],
    KEY_VOLUNTEER: ["KEY_VOLUNTEER_AGREEMENT"],
};

/** The document's highest adopted version, or null before any is adopted. */
export function currentAgreementVersion(db: DbClient, document: AgreementDocument) {
    return db.agreementDocumentVersion.findFirst({ where: { document }, orderBy: { version: "desc" } });
}

/** The document's lowest adopted version: the one in use before any adoption, which a request recording no version was sent at. */
export async function agreementBaselineVersion(db: DbClient, document: AgreementDocument): Promise<number | null> {
    return (await db.agreementDocumentVersion.findFirst({ where: { document }, orderBy: { version: "asc" }, select: { version: true } }))?.version ?? null;
}

/** The minimum in force and when it was set, or null before any version is adopted. */
export async function agreementMinimumSetting(db: DbClient, document: AgreementDocument): Promise<{ minimumVersion: number; setAt: Date } | null> {
    const [current, change] = await Promise.all([
        currentAgreementVersion(db, document),
        db.agreementMinimumChange.findFirst({ where: { document }, orderBy: [{ changedAt: "desc" }, { id: "desc" }] }),
    ]);
    if (!current) return null;
    if (change && change.changedAt >= current.adoptedAt) return { minimumVersion: change.minimumVersion, setAt: change.changedAt };
    return { minimumVersion: current.minimumVersion, setAt: current.adoptedAt };
}

/** The lowest version that counts, or null before any version is adopted. */
export async function agreementMinimum(db: DbClient, document: AgreementDocument): Promise<number | null> {
    return (await agreementMinimumSetting(db, document))?.minimumVersion ?? null;
}

/**
 * Holds `document`'s minimum still until the transaction ends. Taken before any row
 * lock by whatever sets the minimum and by the store of a new signing request, so a
 * raise either sees the stored request or is seen by the store.
 */
export async function lockAgreementMinimum(tx: TxClient, document: AgreementDocument): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agreement-minimum:${document}`}))`;
}

/**
 * Matches an unsigned request sent at a version below `minimum`. A request recording
 * no version was sent at `baseline`, so it matches when the baseline is below.
 */
export function requestBelowWhere(minimum: number, baseline: number | null) {
    const unstamped = baseline !== null && baseline < minimum ? [{ agreementVersion: null }] : [];
    return { OR: [{ agreementVersion: { lt: minimum } }, ...unstamped] };
}

/**
 * The membership version below which a signature is owed now rather than at the
 * next renewal: the highest minimum a "re-sign now" adoption or minimum change set,
 * capped by the current minimum, since a lowered minimum brings signatures back in
 * range. Null when nothing asked for a re-sign now.
 */
export async function membershipResignNowFloor(db: DbClient): Promise<number | null> {
    const minimum = await agreementMinimum(db, "MEMBERSHIP");
    if (minimum === null) return null;
    const where = { document: "MEMBERSHIP" as const, resignTiming: "NOW" as const };
    const [adopted, changed] = await Promise.all([
        db.agreementDocumentVersion.aggregate({ where, _max: { minimumVersion: true } }),
        db.agreementMinimumChange.aggregate({ where, _max: { minimumVersion: true } }),
    ]);
    const nowMinimums = [adopted._max.minimumVersion, changed._max.minimumVersion].filter((v): v is number => v !== null);
    if (nowMinimums.length === 0) return null;
    return Math.min(minimum, Math.max(...nowMinimums));
}
