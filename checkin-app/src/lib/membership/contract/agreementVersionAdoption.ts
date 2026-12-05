import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { Prisma, type AgreementDocument, type AgreementSignatureSource } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import type { SealedClient } from "@/lib/lifecycle/sealed";
import { personActor, systemActor } from "@/lib/auditActor";
import { config } from "@/lib/config";
import { AgreementUnavailableError, readAgreementObject } from "@/lib/membership/contract/agreementDocument";

/**
 * Adopts the agreement files in use as the first recorded versions (membership 7,
 * Key Volunteer Agreement 2) and records every existing signature against them, in
 * one transaction (docs/in-design/AGREEMENT_DOCUMENT_VERSIONS.md, "Existing records").
 * Run once per instance by scripts/adopt-agreement-versions.ts.
 */

export const FIRST_VERSIONS = [
    {
        document: "MEMBERSHIP",
        version: 7,
        s3Key: "agreements/membership/7.pdf",
        label: "Membership agreement",
        note: "The membership agreement in use, 6.1.1, renumbered 7 by the Board.",
    },
    {
        document: "KEY_VOLUNTEER",
        version: 2,
        s3Key: "agreements/key-volunteer/2.pdf",
        label: "Key Volunteer Agreement",
        note: "The Key Volunteer Agreement in use, 1.1.1, renumbered 2 by the Board.",
    },
] as const satisfies readonly {
    document: AgreementDocument;
    version: number;
    s3Key: string;
    label: string;
    note: string;
}[];

export type FirstVersion = (typeof FIRST_VERSIONS)[number];

const MEMBERSHIP_VERSION = 7;
const KVA_VERSION = 2;
const KVA_VERSION_BEFORE = 1;
const MEMBERSHIP_KINDS = ["INITIAL", "RENEWAL", "PERSON_AGREEMENT"] as const;
const GRANDFATHER_ACTOR = "migration:key-volunteer-grandfather";
const BACKFILL_ACTOR = systemActor("migration:agreement-document-versions");

/** A refusal the person running the script can act on; nothing has been written. */
export class AdoptionRefused extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AdoptionRefused";
    }
}

export interface Fingerprint {
    sha256: string;
    byteSize: number;
    pageCount: number;
}

export type AdoptedFile = FirstVersion & Fingerprint;

export interface ExistingVersion {
    document: AgreementDocument;
    version: number;
    sha256: string;
}

export interface SignatureMarkers {
    /** Created by the grandfather migration, with no request ever sent. */
    grandfathered: boolean;
    /** Has the audit row the Board's "record signature" action writes. */
    boardRecorded: boolean;
}

export type AdoptionResult =
    | { outcome: "already-adopted" }
    | {
          outcome: "adopted";
          versions: { document: AgreementDocument; version: number; sha256: string }[];
          keyVolunteerRowsMoved: number;
          membershipRowsVersioned: number;
          signatureSources: Partial<Record<AgreementSignatureSource, number>>;
      };

export async function fingerprintPdf(pdf: Buffer, label: string): Promise<Fingerprint> {
    let pageCount: number;
    try {
        pageCount = (await PDFDocument.load(pdf)).getPageCount();
    } catch {
        throw new AdoptionRefused(`${label}: the file is not a readable PDF.`);
    }
    return { sha256: createHash("sha256").update(pdf).digest("hex"), byteSize: pdf.length, pageCount };
}

/**
 * Whether to adopt, or nothing is left to do. Refuses a document that already has
 * a different version adopted, or this version under a different fingerprint.
 */
export function planAdoption(existing: ExistingVersion[], files: AdoptedFile[]): "adopt" | "already-adopted" {
    let matched = 0;
    for (const file of files) {
        for (const row of existing.filter((e) => e.document === file.document)) {
            if (row.version !== file.version) {
                throw new AdoptionRefused(
                    `${file.label} already has version ${row.version} adopted; this script adopts only version ${file.version}, as the first.`,
                );
            }
            if (row.sha256 !== file.sha256) {
                throw new AdoptionRefused(
                    `${file.label} version ${file.version} is already adopted with fingerprint ${row.sha256}, but ${file.s3Key} now has ${file.sha256}. The file has changed since adoption; restore the adopted file.`,
                );
            }
            matched++;
        }
    }
    if (matched === files.length) return "already-adopted";
    if (matched > 0) throw new AdoptionRefused("Only one of the two versions is adopted. Resolve this by hand.");
    return "adopt";
}

/** How an existing signature was made, by the rule in "Existing records". */
export function signatureSourceFor(markers: SignatureMarkers, production: boolean): AgreementSignatureSource {
    if (markers.grandfathered) return "GRANDFATHERED";
    if (markers.boardRecorded) return "BOARD_RECORDED";
    return production ? "ZOHO" : "MOCK";
}

interface SignedRow extends SignatureMarkers {
    id: number;
    kind: string;
    agreementVersion: number | null;
}

/** Inserts both versions and backfills every signature, on the caller's transaction. */
export async function adoptAgreementVersions(
    tx: TxClient,
    input: { files: AdoptedFile[]; adoptedById: number; production: boolean },
): Promise<AdoptionResult> {
    const { files, adoptedById, production } = input;

    // Serialises against a concurrent run and the Board's KVA version bump.
    const [settings] = await tx.$queryRaw<{ keyVolunteerAgreementVersion: number }[]>`
        SELECT "keyVolunteerAgreementVersion" FROM "BoardSettings" WHERE id = 1 FOR UPDATE`;

    const existing = await tx.agreementDocumentVersion.findMany({
        where: { document: { in: files.map((f) => f.document) } },
        select: { document: true, version: true, sha256: true },
    });
    if (planAdoption(existing, files) === "already-adopted") return { outcome: "already-adopted" };

    const adopter = await tx.personRole.findFirst({ where: { personId: adoptedById, role: "BOARD" }, select: { personId: true } });
    if (!adopter) throw new AdoptionRefused(`Person ${adoptedById} is not a Board member; name the Board member who adopted the versions.`);

    const kvaCounter = settings?.keyVolunteerAgreementVersion ?? KVA_VERSION_BEFORE;
    const laterKva = await tx.orgMembershipProcess.count({
        where: { kind: "KEY_VOLUNTEER_AGREEMENT", agreementVersion: { gt: KVA_VERSION } },
    });
    if (kvaCounter > KVA_VERSION || laterKva > 0) {
        throw new AdoptionRefused(
            `The Key Volunteer Agreement version has moved past ${KVA_VERSION} on this instance, so its signatures cannot be renumbered. Resolve this by hand.`,
        );
    }

    for (const file of files) {
        const row = await tx.agreementDocumentVersion.create({
            data: {
                document: file.document,
                version: file.version,
                s3Key: file.s3Key,
                sha256: file.sha256,
                byteSize: file.byteSize,
                pageCount: file.pageCount,
                minimumVersion: file.version,
                adoptedById,
                note: file.note,
            },
            select: { id: true },
        });
        await tx.auditLog.create({
            data: {
                ...personActor(adoptedById),
                action: "CREATE",
                tableName: "AgreementDocumentVersion",
                affectedEntityId: row.id,
                newData: {
                    document: file.document,
                    version: file.version,
                    s3Key: file.s3Key,
                    sha256: file.sha256,
                    minimumVersion: file.version,
                },
            },
        });
    }

    if (kvaCounter < KVA_VERSION) {
        await tx.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, keyVolunteerAgreementVersion: KVA_VERSION },
            update: { keyVolunteerAgreementVersion: KVA_VERSION },
        });
        await tx.auditLog.create({
            data: {
                ...BACKFILL_ACTOR,
                action: "EDIT",
                tableName: "BoardSettings",
                affectedEntityId: 1,
                oldData: { keyVolunteerAgreementVersion: kvaCounter },
                newData: { keyVolunteerAgreementVersion: KVA_VERSION },
            },
        });
    }

    const changes = new Map<number, { oldData: Record<string, unknown>; newData: Record<string, unknown> }>();
    const change = (id: number) => {
        let c = changes.get(id);
        if (!c) changes.set(id, (c = { oldData: {}, newData: {} }));
        return c;
    };

    const kvaRows = await tx.orgMembershipProcess.findMany({
        where: { kind: "KEY_VOLUNTEER_AGREEMENT", agreementVersion: KVA_VERSION_BEFORE },
        select: { id: true },
    });
    const kvaIds = kvaRows.map((r) => r.id);
    if (kvaIds.length > 0) {
        await tx.orgMembershipProcess.updateMany({ where: { id: { in: kvaIds } }, data: { agreementVersion: KVA_VERSION } });
        for (const id of kvaIds) {
            const c = change(id);
            c.oldData.agreementVersion = KVA_VERSION_BEFORE;
            c.newData.agreementVersion = KVA_VERSION;
        }
    }

    const signed = await tx.$queryRaw<SignedRow[]>`
        SELECT p.id, p.kind::text AS kind, p."agreementVersion",
            (p.kind = 'KEY_VOLUNTEER_AGREEMENT' AND p."zohoEnvelopeId" IS NULL AND EXISTS (
                SELECT 1 FROM "AuditLog" a
                WHERE a."tableName" = 'OrgMembershipProcess' AND a."affectedEntityId" = p.id
                  AND a.action = 'CREATE' AND a."actorSystem" = ${GRANDFATHER_ACTOR}
            )) AS grandfathered,
            EXISTS (
                SELECT 1 FROM "AuditLog" a
                WHERE a."tableName" = 'OrgMembershipProcess' AND a."affectedEntityId" = p.id
                  AND a."actorSystem" IS NULL
                  AND a."newData"->>'contractSignedAt' = 'true'
                  AND (a."newData"->'zohoSignerPersonId') IS NOT NULL
            ) AS "boardRecorded"
        FROM "OrgMembershipProcess" p
        WHERE p."contractSignedAt" IS NOT NULL
          AND p."signatureSource" IS NULL
          AND p.kind::text IN (${Prisma.join([...MEMBERSHIP_KINDS, "KEY_VOLUNTEER_AGREEMENT"])})`;

    const membershipIds = signed.filter((r) => (MEMBERSHIP_KINDS as readonly string[]).includes(r.kind)).map((r) => r.id);
    if (membershipIds.length > 0) {
        await tx.orgMembershipProcess.updateMany({ where: { id: { in: membershipIds } }, data: { agreementVersion: MEMBERSHIP_VERSION } });
        for (const row of signed.filter((r) => membershipIds.includes(r.id))) {
            const c = change(row.id);
            c.oldData.agreementVersion = row.agreementVersion;
            c.newData.agreementVersion = MEMBERSHIP_VERSION;
        }
    }

    const bySource = new Map<AgreementSignatureSource, number[]>();
    for (const row of signed) {
        const source = signatureSourceFor(row, production);
        bySource.set(source, [...(bySource.get(source) ?? []), row.id]);
        change(row.id).newData.signatureSource = source;
    }
    for (const [source, ids] of bySource) {
        await tx.orgMembershipProcess.updateMany({ where: { id: { in: ids } }, data: { signatureSource: source } });
    }

    if (changes.size > 0) {
        await tx.auditLog.createMany({
            data: [...changes].map(([id, c]) => ({
                ...BACKFILL_ACTOR,
                action: "EDIT" as const,
                tableName: "OrgMembershipProcess",
                affectedEntityId: id,
                oldData: c.oldData as Prisma.InputJsonObject,
                newData: c.newData as Prisma.InputJsonObject,
            })),
        });
    }

    return {
        outcome: "adopted",
        versions: files.map((f) => ({ document: f.document, version: f.version, sha256: f.sha256 })),
        keyVolunteerRowsMoved: kvaIds.length,
        membershipRowsVersioned: membershipIds.length,
        signatureSources: Object.fromEntries([...bySource].map(([s, ids]) => [s, ids.length])),
    };
}

export interface AdoptionDeps {
    readFile: (file: FirstVersion) => Promise<Buffer>;
    production: boolean;
}

function readFirstVersion(file: FirstVersion): Promise<Buffer> {
    return readAgreementObject(file.s3Key, file.label, "Copy the agreement in use to that key first.");
}

/** Reads and fingerprints both files, then adopts them in one transaction. */
export async function runAgreementVersionAdoption(
    db: SealedClient,
    adoptedById: number,
    deps: Partial<AdoptionDeps> = {},
): Promise<AdoptionResult> {
    const readFile = deps.readFile ?? readFirstVersion;
    const production = deps.production ?? config.isProd();
    const missing: string[] = [];
    const files: AdoptedFile[] = [];
    for (const file of FIRST_VERSIONS) {
        try {
            const pdf = await readFile(file);
            files.push({ ...file, ...(await fingerprintPdf(pdf, file.label)) });
        } catch (e) {
            if (!(e instanceof AgreementUnavailableError)) throw e;
            missing.push(e.message);
        }
    }
    if (missing.length > 0) throw new AdoptionRefused(missing.join(" "));

    return db.$transaction(
        (tx) => adoptAgreementVersions(tx, { files, adoptedById, production }),
        { maxWait: 60_000, timeout: 120_000 },
    );
}
