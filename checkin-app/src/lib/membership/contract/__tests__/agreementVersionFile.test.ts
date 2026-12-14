/**
 * @jest-environment node
 */
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";

const sendMock = jest.fn();
jest.mock("@aws-sdk/client-s3", () => ({
    S3Client: jest.fn().mockImplementation(() => ({ send: sendMock })),
    GetObjectCommand: jest.fn().mockImplementation((input) => ({ input })),
    NoSuchKey: class NoSuchKey extends Error {},
}));

import { agreementVersionKey, inspectAgreementFile, readAgreementFile, signFieldsFit } from "@/lib/membership/contract/agreementVersionFile";
import { SIGN_FIELDS } from "@/lib/membership/contract/signFields";

async function pdf(pages: [number, number][]): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (const size of pages) doc.addPage(size);
    return Buffer.from(await doc.save());
}

describe("agreementVersionKey", () => {
    it("names each version's own key, never the fixed one", () => {
        expect(agreementVersionKey("MEMBERSHIP", 8)).toBe("agreements/membership/8.pdf");
        expect(agreementVersionKey("KEY_VOLUNTEER", 3)).toBe("agreements/key-volunteer/3.pdf");
    });
});

describe("signFieldsFit", () => {
    it("fits on a letter page and not on a page with no size", () => {
        expect(signFieldsFit(SIGN_FIELDS, 612, 792)).toBe(true);
        expect(signFieldsFit(SIGN_FIELDS, 0, 792)).toBe(false);
    });

    it("refuses a page too small to give a field any size", () => {
        expect(signFieldsFit(SIGN_FIELDS, 5, 5)).toBe(false);
    });
});

describe("inspectAgreementFile", () => {
    it("fingerprints a PDF whose last page holds the fields", async () => {
        const bytes = await pdf([[612, 792], [612, 792]]);
        expect(await inspectAgreementFile("MEMBERSHIP", bytes)).toEqual({
            ok: true,
            facts: { sha256: createHash("sha256").update(bytes).digest("hex"), byteSize: bytes.length, pageCount: 2 },
        });
    });

    it("refuses bytes that are not a PDF", async () => {
        expect(await inspectAgreementFile("KEY_VOLUNTEER", Buffer.from("not a pdf"))).toMatchObject({ ok: false, problem: "unreadable" });
    });

    it("refuses a PDF whose last page can't hold the fields", async () => {
        expect(await inspectAgreementFile("MEMBERSHIP", await pdf([[612, 792], [5, 5]]))).toMatchObject({ ok: false, problem: "fields_do_not_fit" });
    });
});

describe("readAgreementFile", () => {
    const prevBucket = process.env.AGREEMENT_PDF_S3_BUCKET;
    afterEach(() => sendMock.mockReset());
    afterAll(() => {
        process.env.AGREEMENT_PDF_S3_BUCKET = prevBucket;
    });

    it("reports an unset bucket without reaching S3", async () => {
        delete process.env.AGREEMENT_PDF_S3_BUCKET;
        expect(await readAgreementFile("MEMBERSHIP", "agreements/membership/8.pdf")).toMatchObject({ ok: false, problem: "no_bucket" });
        expect(sendMock).not.toHaveBeenCalled();
    });

    it("reports a missing object as missing", async () => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "agreements-test";
        sendMock.mockRejectedValueOnce(Object.assign(new Error("gone"), { name: "NoSuchKey" }));
        expect(await readAgreementFile("MEMBERSHIP", "agreements/membership/8.pdf")).toMatchObject({ ok: false, problem: "missing" });
    });

    it("reads the object at the version key", async () => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "agreements-test";
        const bytes = await pdf([[612, 792]]);
        sendMock.mockResolvedValueOnce({ Body: { transformToByteArray: async () => new Uint8Array(bytes) } });
        expect(await readAgreementFile("KEY_VOLUNTEER", "agreements/key-volunteer/3.pdf")).toMatchObject({ ok: true, facts: { pageCount: 1 } });
        expect(sendMock.mock.calls[0][0].input).toEqual({ Bucket: "agreements-test", Key: "agreements/key-volunteer/3.pdf" });
    });

    it("re-throws any other S3 failure", async () => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "agreements-test";
        sendMock.mockRejectedValueOnce(new Error("AccessDenied"));
        await expect(readAgreementFile("MEMBERSHIP", "agreements/membership/8.pdf")).rejects.toThrow("AccessDenied");
    });
});
