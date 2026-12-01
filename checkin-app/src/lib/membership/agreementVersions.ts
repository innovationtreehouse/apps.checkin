import type { AgreementDocument } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";

/**
 * Reads over the adopted versions of the membership agreement and the Key
 * Volunteer Agreement. A document's current version is its highest adopted
 * `version`, and its minimum is that row's `minimumVersion`.
 */

/** The document's highest adopted version, or null before any is adopted. */
export function currentAgreementVersion(db: DbClient, document: AgreementDocument) {
    return db.agreementDocumentVersion.findFirst({ where: { document }, orderBy: { version: "desc" } });
}

/** The lowest version that counts, or null before any version is adopted. */
export async function agreementMinimum(db: DbClient, document: AgreementDocument): Promise<number | null> {
    return (await currentAgreementVersion(db, document))?.minimumVersion ?? null;
}
