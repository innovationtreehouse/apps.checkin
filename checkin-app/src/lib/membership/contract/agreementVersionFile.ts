import { createHash } from "node:crypto";
import { GetObjectCommand, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import { PDFDocument } from "pdf-lib";
import { config } from "@/lib/config";
import { KVA_SIGN_FIELDS, SIGN_FIELDS, toZohoFields, type SignFieldSpec } from "@/lib/membership/contract/signFields";
import type { AgreementDocument } from "@/generated/prisma/client";

/**
 * Reads an adopted version's PDF from the agreement bucket by its version key, and
 * fingerprints it. Adoption and the nightly check read through here; the bucket is
 * read-only to the app, so a sysadmin places each file by hand.
 */

const KEY_PREFIX: Record<AgreementDocument, string> = {
    MEMBERSHIP: "agreements/membership",
    KEY_VOLUNTEER: "agreements/key-volunteer",
};

const FIELDS: Record<AgreementDocument, readonly SignFieldSpec[]> = {
    MEMBERSHIP: SIGN_FIELDS,
    KEY_VOLUNTEER: KVA_SIGN_FIELDS,
};

/** Where version `version` of `document` is stored, e.g. agreements/membership/8.pdf. */
export function agreementVersionKey(document: AgreementDocument, version: number): string {
    return `${KEY_PREFIX[document]}/${version}.pdf`;
}

/** The facts adoption records about a version's file. */
export interface AgreementFileFacts {
    sha256: string;
    byteSize: number;
    pageCount: number;
}

/** Why a version's file can't be used. */
export type AgreementFileProblem = "no_bucket" | "missing" | "unreadable" | "fields_do_not_fit";

export type AgreementFileRead = { ok: true; facts: AgreementFileFacts } | { ok: false; problem: AgreementFileProblem; detail: string };

let s3: S3Client | null = null;
function s3Client(): S3Client {
    if (!s3) s3 = new S3Client({ region: config.awsRegion() });
    return s3;
}

/** Hex SHA-256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** True when each signature field lands inside the page with a non-zero size. */
export function signFieldsFit(specs: readonly SignFieldSpec[], width: number, height: number): boolean {
    if (!(width > 0 && height > 0)) return false;
    return toZohoFields(specs, "", 0, width, height).every(
        (f) => f.abs_width >= 1 && f.abs_height >= 1 && f.x_coord >= 0 && f.y_coord >= 0 && f.x_coord + f.abs_width <= width && f.y_coord + f.abs_height <= height,
    );
}

/** Fingerprints `bytes` and checks they are a PDF whose last page holds `document`'s signature fields. */
export async function inspectAgreementFile(document: AgreementDocument, bytes: Buffer): Promise<AgreementFileRead> {
    let pdf: PDFDocument;
    try {
        pdf = await PDFDocument.load(bytes);
    } catch (e) {
        return { ok: false, problem: "unreadable", detail: `The file is not a readable PDF: ${e instanceof Error ? e.message : String(e)}` };
    }
    const pageCount = pdf.getPageCount();
    if (pageCount === 0) return { ok: false, problem: "unreadable", detail: "The PDF has no pages." };
    const { width, height } = pdf.getPage(pageCount - 1).getSize();
    if (!signFieldsFit(FIELDS[document], width, height)) {
        return { ok: false, problem: "fields_do_not_fit", detail: "The signature fields don't fit on the PDF's last page." };
    }
    return { ok: true, facts: { sha256: sha256Hex(bytes), byteSize: bytes.length, pageCount } };
}

/** The bytes stored at `key`, or null when no object is there. Throws on any other S3 failure. */
export async function readAgreementObject(key: string): Promise<Buffer | null> {
    const bucket = config.agreementPdfBucket();
    if (!bucket) throw new Error("AGREEMENT_PDF_S3_BUCKET is not set.");
    try {
        const res = await s3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!res.Body) return null;
        return Buffer.from(await res.Body.transformToByteArray());
    } catch (e) {
        if (e instanceof NoSuchKey || (e as { name?: string })?.name === "NoSuchKey") return null;
        throw e;
    }
}

/** Reads and inspects the file at `key`. */
export async function readAgreementFile(document: AgreementDocument, key: string): Promise<AgreementFileRead> {
    if (!config.agreementPdfBucket()) return { ok: false, problem: "no_bucket", detail: "The agreement bucket (AGREEMENT_PDF_S3_BUCKET) is not set." };
    const bytes = await readAgreementObject(key);
    if (!bytes) return { ok: false, problem: "missing", detail: `No file at ${key}.` };
    return inspectAgreementFile(document, bytes);
}
