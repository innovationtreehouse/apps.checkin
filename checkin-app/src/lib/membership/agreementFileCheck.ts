import type { AgreementDocument } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { config } from "@/lib/config";
import { message, withTimeout, type ConfigCheck } from "@/lib/configHealth";
import { readAgreementObject, sha256Hex } from "@/lib/membership/contract/agreementVersionFile";
import {
    AGREEMENT_DOCUMENTS,
    AGREEMENT_LABEL,
    agreementBaselineVersion,
    agreementMinimum,
    currentAgreementVersion,
    requestBelowWhere,
    SIGNING_KINDS,
} from "@/lib/membership/agreementVersions";
import { listAgreementResign } from "@/lib/membership/agreementResign";
import { KVA_KIND } from "@/lib/membership/keyVolunteerProcess";
import { fromWhere, openProcess } from "@/lib/membership/lifecycle";

/**
 * The nightly check that every adopted agreement file still matches its fingerprint,
 * and the System status rows that report it. A failure is an unresolved
 * IntegrationErrorLog row under AGREEMENT_FILE_SOURCE; each run resolves the last
 * run's rows and writes its own, so the unresolved rows are the latest result. The
 * check only warns: signing never reads it.
 */

export const AGREEMENT_FILE_SOURCE = "agreement-file";

/** One version whose file failed the check, as its log row's context records it. */
export interface AgreementFileFailure {
    document: AgreementDocument;
    version: number;
    s3Key: string;
    problem: "missing" | "changed" | "unreadable";
    detail: string;
}

/** Reads every adopted version's file and records the ones missing or no longer matching. */
export async function checkAgreementFiles(): Promise<{ checked: number; failures: number }> {
    const versions = await prisma.agreementDocumentVersion.findMany({
        select: { document: true, version: true, s3Key: true, sha256: true },
        orderBy: [{ document: "asc" }, { version: "asc" }],
    });
    const failures: AgreementFileFailure[] = [];
    for (const v of versions) {
        const failure = (problem: AgreementFileFailure["problem"], detail: string) => failures.push({ document: v.document, version: v.version, s3Key: v.s3Key, problem, detail });
        try {
            const bytes = await readAgreementObject(v.s3Key);
            if (!bytes) failure("missing", `No file at ${v.s3Key}.`);
            else if (sha256Hex(bytes) !== v.sha256) failure("changed", `The file at ${v.s3Key} no longer matches the fingerprint recorded when it was adopted.`);
        } catch (e) {
            failure("unreadable", `The file at ${v.s3Key} could not be read: ${message(e)}`);
        }
    }
    const now = new Date();
    await prisma.$transaction([
        prisma.integrationErrorLog.updateMany({ where: { source: AGREEMENT_FILE_SOURCE, resolvedAt: null }, data: { resolvedAt: now } }),
        prisma.integrationErrorLog.createMany({
            data: failures.map((f) => ({
                source: AGREEMENT_FILE_SOURCE,
                message: `${AGREEMENT_LABEL[f.document]} version ${f.version}: ${f.detail}`,
                context: { ...f },
                timestamp: now,
            })),
        }),
    ]);
    return { checked: versions.length, failures: failures.length };
}

/** The latest run's failures, oldest version first. */
export async function currentAgreementFileFailures(): Promise<AgreementFileFailure[]> {
    const rows = await prisma.integrationErrorLog.findMany({
        where: { source: AGREEMENT_FILE_SOURCE, resolvedAt: null },
        select: { context: true },
        orderBy: { id: "asc" },
    });
    return rows.flatMap(({ context }) => (isFailure(context) ? [context] : []));
}

function isFailure(value: unknown): value is AgreementFileFailure {
    if (typeof value !== "object" || value === null) return false;
    const v = value as Record<string, unknown>;
    return (v.document === "MEMBERSHIP" || v.document === "KEY_VOLUNTEER") && typeof v.version === "number" && typeof v.s3Key === "string" && typeof v.detail === "string";
}

/** One Problems notice per failing version, linking to System status. */
export async function agreementFileNotices(): Promise<{ text: string; href: string | null }[]> {
    return (await currentAgreementFileFailures()).map((f) => ({
        text: `${AGREEMENT_LABEL[f.document]} version ${f.version} failed the nightly file check: ${f.problem === "missing" ? "the file is missing" : f.problem === "changed" ? "the file has changed" : "the file could not be read"}`,
        href: "/system-status",
    }));
}

/** People owing a signature at the minimum: Key Volunteers for the KVA, the needs-to-re-sign list for membership. */
async function owingCount(document: AgreementDocument, minimum: number): Promise<number> {
    if (document === "MEMBERSHIP") return (await listAgreementResign()).length;
    return prisma.personRole.count({
        where: {
            role: "KEY_VOLUNTEER",
            person: { personBgProcesses: { none: { kind: KVA_KIND, status: "ACTIVE", agreementVersion: { gte: minimum } } } },
        },
    });
}

/** Unsigned requests open at a version older than `current`; one recording no version counts as the baseline. */
async function olderRequestCount(document: AgreementDocument, current: number): Promise<number> {
    const baseline = await agreementBaselineVersion(prisma, document);
    return prisma.orgMembershipProcess.count({
        where: {
            kind: { in: [...SIGNING_KINDS[document]] },
            contractSignedAt: null,
            zohoEnvelopeId: { not: null },
            AND: [requestBelowWhere(current, baseline), document === "KEY_VOLUNTEER" ? fromWhere("PENDING_EXTERNAL_ACTION") : openProcess.where],
        },
    });
}

async function agreementCheck(document: AgreementDocument, failures: AgreementFileFailure[]): Promise<ConfigCheck> {
    const id = `agreement-versions-${document === "MEMBERSHIP" ? "membership" : "key-volunteer"}`;
    const label = `${AGREEMENT_LABEL[document]} versions`;
    const [current, minimum] = await Promise.all([currentAgreementVersion(prisma, document), agreementMinimum(prisma, document)]);
    if (!current || minimum === null) {
        return {
            id,
            label,
            ok: config.isLocal(),
            detail: "No version adopted yet. The setup script adopts the version in use; until then signatures record no version.",
            href: "/settings/membership",
        };
    }
    const [owing, older] = await Promise.all([owingCount(document, minimum), olderRequestCount(document, current.version)]);
    const failed = failures.filter((f) => f.document === document);
    const fileCheck = failed.length === 0
        ? "Nightly file check: every version matches its fingerprint."
        : `Nightly file check FAILED: ${failed.map((f) => `version ${f.version} (${f.detail})`).join("; ")}`;
    const owes = document === "MEMBERSHIP" ? `${owing} on the needs-to-re-sign list` : `${owing} Key Volunteer(s) owe a signature at the minimum`;
    return {
        id,
        label,
        ok: failed.length === 0,
        detail: `Version ${current.version} at ${current.s3Key}, minimum ${minimum}. ${fileCheck} ${owes}; ${older} open request(s) at an older version.`,
        href: "/settings/membership",
    };
}

/** One System status row per agreement, read live. */
export async function agreementVersionChecks(): Promise<ConfigCheck[]> {
    try {
        const failures = await withTimeout(currentAgreementFileFailures(), "The agreement file check");
        return await withTimeout(Promise.all(AGREEMENT_DOCUMENTS.map((d) => agreementCheck(d, failures))), "The agreement version status");
    } catch (err) {
        return [{ id: "agreement-versions", label: "Agreement versions", ok: false, detail: `Could not read them: ${message(err)}.` }];
    }
}
