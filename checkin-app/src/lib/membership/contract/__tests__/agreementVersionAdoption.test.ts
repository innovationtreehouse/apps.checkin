/**
 * @jest-environment node
 */
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import type { SealedClient } from "@/lib/lifecycle/sealed";
import type { TxClient } from "@/lib/db-client";
import { AgreementUnavailableError } from "@/lib/membership/contract/agreementDocument";
import {
    AdoptionRefused,
    FIRST_VERSIONS,
    adoptAgreementVersions,
    fingerprintPdf,
    planAdoption,
    runAgreementVersionAdoption,
    signatureSourceFor,
    type AdoptedFile,
    type FirstVersion,
} from "@/lib/membership/contract/agreementVersionAdoption";

async function pdf(pages: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) doc.addPage([612, 792]);
    return Buffer.from(await doc.save());
}

function adopted(sha: { MEMBERSHIP: string; KEY_VOLUNTEER: string }): AdoptedFile[] {
    return FIRST_VERSIONS.map((f) => ({ ...f, sha256: sha[f.document], byteSize: 100, pageCount: 3 }));
}

const FILES = adopted({ MEMBERSHIP: "a".repeat(64), KEY_VOLUNTEER: "b".repeat(64) });

describe("signatureSourceFor", () => {
    it.each([
        [{ grandfathered: true, boardRecorded: false }, true, "GRANDFATHERED"],
        [{ grandfathered: true, boardRecorded: true }, true, "GRANDFATHERED"],
        [{ grandfathered: false, boardRecorded: true }, true, "BOARD_RECORDED"],
        [{ grandfathered: false, boardRecorded: true }, false, "BOARD_RECORDED"],
        [{ grandfathered: false, boardRecorded: false }, true, "ZOHO"],
        [{ grandfathered: false, boardRecorded: false }, false, "MOCK"],
    ] as const)("%o on production=%s is %s", (markers, production, source) => {
        expect(signatureSourceFor(markers, production)).toBe(source);
    });
});

describe("planAdoption", () => {
    it("adopts when neither version exists", () => {
        expect(planAdoption([], FILES)).toBe("adopt");
    });

    it("is a no-op when both versions exist with the same fingerprints", () => {
        const existing = FILES.map((f) => ({ document: f.document, version: f.version, sha256: f.sha256 }));
        expect(planAdoption(existing, FILES)).toBe("already-adopted");
    });

    it("stops when a version is adopted with a different fingerprint", () => {
        const existing = [
            { document: "MEMBERSHIP" as const, version: 7, sha256: "a".repeat(64) },
            { document: "KEY_VOLUNTEER" as const, version: 2, sha256: "c".repeat(64) },
        ];
        expect(() => planAdoption(existing, FILES)).toThrow(AdoptionRefused);
        expect(() => planAdoption(existing, FILES)).toThrow(/Key Volunteer Agreement version 2 is already adopted with fingerprint c+/);
    });

    it("stops when a document already has another version adopted", () => {
        const existing = [{ document: "MEMBERSHIP" as const, version: 8, sha256: "a".repeat(64) }];
        expect(() => planAdoption(existing, FILES)).toThrow(/already has version 8 adopted/);
    });

    it("stops when only one of the two is adopted", () => {
        const existing = [{ document: "MEMBERSHIP" as const, version: 7, sha256: "a".repeat(64) }];
        expect(() => planAdoption(existing, FILES)).toThrow(/Only one of the two/);
    });
});

describe("fingerprintPdf", () => {
    it("returns the SHA-256, size and page count", async () => {
        const bytes = await pdf(3);
        expect(await fingerprintPdf(bytes, "x")).toEqual({
            sha256: createHash("sha256").update(bytes).digest("hex"),
            byteSize: bytes.length,
            pageCount: 3,
        });
    });

    it("refuses a file that is not a PDF", async () => {
        await expect(fingerprintPdf(Buffer.from("not a pdf"), "Membership agreement")).rejects.toThrow(
            new AdoptionRefused("Membership agreement: the file is not a readable PDF."),
        );
    });
});

describe("runAgreementVersionAdoption", () => {
    function db() {
        return { $transaction: jest.fn() };
    }

    it("refuses, naming every missing file, before opening a transaction", async () => {
        const client = db();
        const readFile = jest.fn(async (file: (typeof FIRST_VERSIONS)[number]) => {
            if (file.document === "MEMBERSHIP") return pdf(2);
            throw new AgreementUnavailableError(`${file.label} PDF not found at s3://bucket/${file.s3Key}.`);
        });
        await expect(
            runAgreementVersionAdoption(client as unknown as SealedClient, 5, { readFile, production: true }),
        ).rejects.toThrow(new AdoptionRefused("Key Volunteer Agreement PDF not found at s3://bucket/agreements/key-volunteer/2.pdf."));
        expect(readFile).toHaveBeenCalledTimes(2);
        expect(client.$transaction).not.toHaveBeenCalled();
    });

    it("rethrows an S3 error that is not a missing file", async () => {
        const client = db();
        const readFile = jest.fn(async () => {
            throw new Error("AccessDenied");
        });
        await expect(
            runAgreementVersionAdoption(client as unknown as SealedClient, 5, { readFile, production: true }),
        ).rejects.toThrow("AccessDenied");
        expect(client.$transaction).not.toHaveBeenCalled();
    });

    it("reads the two version keys", async () => {
        const client = db();
        client.$transaction.mockResolvedValue({ outcome: "already-adopted" });
        const readFile = jest.fn<Promise<Buffer>, [FirstVersion]>(() => pdf(1));
        await runAgreementVersionAdoption(client as unknown as SealedClient, 5, { readFile, production: true });
        expect(readFile.mock.calls.map(([f]) => f.s3Key)).toEqual(["agreements/membership/7.pdf", "agreements/key-volunteer/2.pdf"]);
    });
});

describe("adoptAgreementVersions", () => {
    it("writes nothing when both versions are already adopted with the same fingerprints", async () => {
        const write = jest.fn();
        const createMany = jest.fn();
        const lock = jest.fn(async () => []);
        const tx = {
            boardSettings: { createMany },
            $queryRaw: lock,
            agreementDocumentVersion: {
                findMany: jest.fn(async () => FILES.map((f) => ({ document: f.document, version: f.version, sha256: f.sha256 }))),
                create: write,
            },
            orgMembershipProcess: { updateMany: write, findMany: write, count: write },
            auditLog: { create: write, createMany: write },
            personRole: { findFirst: write },
        };
        await expect(
            adoptAgreementVersions(tx as unknown as TxClient, { files: FILES, adoptedById: 5, production: true }),
        ).resolves.toEqual({ outcome: "already-adopted" });
        expect(write).not.toHaveBeenCalled();
        // The settings row it locks is created first when missing.
        expect(createMany).toHaveBeenCalledWith({ data: [{ id: 1 }], skipDuplicates: true });
        expect(createMany.mock.invocationCallOrder[0]).toBeLessThan(lock.mock.invocationCallOrder[0]);
    });
});
