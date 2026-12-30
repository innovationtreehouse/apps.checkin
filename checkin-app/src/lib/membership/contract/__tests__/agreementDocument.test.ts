/**
 * @jest-environment node
 */
import { PDFDocument } from "pdf-lib";

// Mock the S3 SDK so loadCurrentAgreementVersion() can be exercised without real AWS.
const sendMock = jest.fn();
jest.mock("@aws-sdk/client-s3", () => {
    class NoSuchKey extends Error {
        constructor() {
            super("NoSuchKey");
            this.name = "NoSuchKey";
        }
    }
    class NotFound extends Error {}
    return {
        S3Client: jest.fn().mockImplementation(() => ({ send: sendMock })),
        GetObjectCommand: jest.fn().mockImplementation((input) => ({ input })),
        HeadObjectCommand: jest.fn().mockImplementation((input) => ({ input })),
        NoSuchKey,
        NotFound,
    };
});

const currentVersionMock = jest.fn();
jest.mock("@/lib/membership/agreementVersions", () => ({
    currentAgreementVersion: (...args: unknown[]) => currentVersionMock(...args),
}));

import { currentAgreementFileInPlace, loadCurrentAgreementVersion, AgreementUnavailableError } from "@/lib/membership/contract/agreementDocument";

const MEMBERSHIP_8 = { document: "MEMBERSHIP", version: 8, s3Key: "agreements/membership/8.pdf", minimumVersion: 7 };

/** Mimic an AWS SDK v3 service error — matched by `.name` (as in production). */
function noSuchKeyError(): Error {
    const err = new Error("The specified key does not exist.");
    err.name = "NoSuchKey";
    return err;
}

async function samplePdf(): Promise<Buffer> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.addPage([612, 792]); // two pages — fields sit on the last
    return Buffer.from(await doc.save());
}

describe("loadCurrentAgreementVersion", () => {
    const prevBucket = process.env.AGREEMENT_PDF_S3_BUCKET;
    beforeEach(() => currentVersionMock.mockResolvedValue(MEMBERSHIP_8));
    afterEach(() => sendMock.mockReset());
    afterAll(() => {
        process.env.AGREEMENT_PDF_S3_BUCKET = prevBucket;
    });

    it("throws AgreementUnavailableError when no bucket is configured", async () => {
        delete process.env.AGREEMENT_PDF_S3_BUCKET;
        await expect(loadCurrentAgreementVersion("MEMBERSHIP")).rejects.toBeInstanceOf(AgreementUnavailableError);
        expect(sendMock).not.toHaveBeenCalled();
    });

    it("throws AgreementUnavailableError when the object is missing (NoSuchKey)", async () => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "checkin-assets-test";
        sendMock.mockRejectedValueOnce(noSuchKeyError());
        await expect(loadCurrentAgreementVersion("MEMBERSHIP")).rejects.toBeInstanceOf(AgreementUnavailableError);
    });

    it("re-throws unexpected S3 errors (not swallowed as 'unavailable')", async () => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "checkin-assets-test";
        sendMock.mockRejectedValueOnce(new Error("AccessDenied"));
        await expect(loadCurrentAgreementVersion("MEMBERSHIP")).rejects.toThrow("AccessDenied");
    });

    it("throws AgreementUnavailableError when no version is adopted, without reading the bucket", async () => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "checkin-assets-test";
        currentVersionMock.mockResolvedValueOnce(null);
        await expect(loadCurrentAgreementVersion("MEMBERSHIP")).rejects.toBeInstanceOf(AgreementUnavailableError);
        expect(sendMock).not.toHaveBeenCalled();
    });

    it("returns the current version's PDF bytes, number and last-page geometry, read from its key", async () => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "checkin-assets-test";
        const bytes = await samplePdf();
        sendMock.mockResolvedValueOnce({
            Body: { transformToByteArray: async () => new Uint8Array(bytes) },
        });

        const res = await loadCurrentAgreementVersion("MEMBERSHIP");
        expect(sendMock.mock.calls[0][0].input).toEqual({ Bucket: "checkin-assets-test", Key: "agreements/membership/8.pdf" });
        expect(currentVersionMock).toHaveBeenCalledWith(expect.anything(), "MEMBERSHIP");
        expect(res.version).toBe(8);
        expect(Buffer.isBuffer(res.pdf)).toBe(true);
        expect(res.lastPageNo).toBe(1);
        expect(res.pageWidth).toBe(612);
        expect(res.pageHeight).toBe(792);
    });
});

describe("currentAgreementFileInPlace", () => {
    const prevBucket = process.env.AGREEMENT_PDF_S3_BUCKET;
    beforeEach(() => {
        process.env.AGREEMENT_PDF_S3_BUCKET = "checkin-assets-test";
        currentVersionMock.mockResolvedValue(MEMBERSHIP_8);
    });
    afterEach(() => sendMock.mockReset());
    afterAll(() => {
        process.env.AGREEMENT_PDF_S3_BUCKET = prevBucket;
    });

    it("is true when the current version's own key holds a file", async () => {
        sendMock.mockResolvedValueOnce({});
        await expect(currentAgreementFileInPlace("MEMBERSHIP")).resolves.toBe(true);
        expect(sendMock.mock.calls[0][0].input).toEqual({ Bucket: "checkin-assets-test", Key: "agreements/membership/8.pdf" });
    });

    it("is false when the file is missing", async () => {
        sendMock.mockRejectedValueOnce(Object.assign(new Error("404"), { name: "NotFound" }));
        await expect(currentAgreementFileInPlace("MEMBERSHIP")).resolves.toBe(false);
    });

    it("is false with no bucket or no adopted version, without asking S3", async () => {
        currentVersionMock.mockResolvedValueOnce(null);
        await expect(currentAgreementFileInPlace("MEMBERSHIP")).resolves.toBe(false);
        delete process.env.AGREEMENT_PDF_S3_BUCKET;
        await expect(currentAgreementFileInPlace("MEMBERSHIP")).resolves.toBe(false);
        expect(sendMock).not.toHaveBeenCalled();
    });

    it("does not call a refused read a missing file", async () => {
        sendMock.mockRejectedValueOnce(new Error("AccessDenied"));
        await expect(currentAgreementFileInPlace("MEMBERSHIP")).rejects.toThrow("AccessDenied");
    });
});
