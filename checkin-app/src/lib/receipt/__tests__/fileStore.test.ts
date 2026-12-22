/**
 * @jest-environment node
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createS3FileStore, createTempDirFileStore } from "../fileStore";

const sendMock = jest.fn();
jest.mock("@aws-sdk/client-s3", () => {
    class NoSuchKey extends Error {}
    const command = (input: unknown) => ({ input });
    return {
        S3Client: jest.fn().mockImplementation(() => ({ send: sendMock })),
        PutObjectCommand: jest.fn().mockImplementation(command),
        GetObjectCommand: jest.fn().mockImplementation(command),
        DeleteObjectCommand: jest.fn().mockImplementation(command),
        NoSuchKey,
    };
});

const BYTES = new Uint8Array(Buffer.from("receipt"));
const digest = createHash("sha256").update(BYTES);

describe("S3 file store", () => {
    const saved = process.env.RECEIPT_FILES_S3_BUCKET;
    beforeEach(() => {
        sendMock.mockReset();
        process.env.RECEIPT_FILES_S3_BUCKET = "bucket";
    });
    afterAll(() => {
        if (saved === undefined) delete process.env.RECEIPT_FILES_S3_BUCKET;
        else process.env.RECEIPT_FILES_S3_BUCKET = saved;
    });

    it("writes once, with the stored hex hash re-encoded as base64 of the raw digest", async () => {
        const hex = digest.copy().digest("hex");
        await createS3FileStore().put("receipts/r1", BYTES, hex);
        expect(sendMock.mock.calls[0][0].input).toEqual({
            Bucket: "bucket",
            Key: "receipts/r1",
            Body: BYTES,
            IfNoneMatch: "*",
            ChecksumSHA256: digest.copy().digest("base64"),
        });
    });

    it("reads a missing object as null and rethrows anything else", async () => {
        const store = createS3FileStore();
        sendMock.mockRejectedValueOnce(Object.assign(new Error("gone"), { name: "NoSuchKey" }));
        await expect(store.get("receipts/r1")).resolves.toBeNull();
        sendMock.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDenied" }));
        await expect(store.get("receipts/r1")).rejects.toThrow("denied");
    });

    it("reads an object's bytes back and deletes only the key it is given", async () => {
        const store = createS3FileStore();
        sendMock.mockResolvedValueOnce({ Body: { transformToByteArray: async () => BYTES } });
        await expect(store.get("receipts/r1")).resolves.toEqual(BYTES);
        sendMock.mockResolvedValueOnce({});
        await store.delete("receipts/r1");
        expect(sendMock.mock.calls.map(([command]) => command.input)).toEqual([
            { Bucket: "bucket", Key: "receipts/r1" },
            { Bucket: "bucket", Key: "receipts/r1" },
        ]);
    });

    it("refuses with 503 and calls nothing when no bucket is set", async () => {
        delete process.env.RECEIPT_FILES_S3_BUCKET;
        await expect(createS3FileStore().put("receipts/r1", BYTES, "00")).rejects.toMatchObject({ status: 503 });
        expect(sendMock).not.toHaveBeenCalled();
    });
});

describe("temp-directory file store", () => {
    it("round-trips, writes once, and reads a deleted file as null", async () => {
        const root = await mkdtemp(join(tmpdir(), "receipt-store-test-"));
        try {
            const store = createTempDirFileStore(root);
            const hex = digest.copy().digest("hex");
            await store.put("mail-items/a", BYTES, hex);
            expect(await store.get("mail-items/a")).toEqual(BYTES);
            await expect(store.put("mail-items/a", BYTES, hex)).rejects.toThrow();
            await store.delete("mail-items/a");
            expect(await store.get("mail-items/a")).toBeNull();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it("throws, rather than reading as missing, when the file cannot be read", async () => {
        const root = await mkdtemp(join(tmpdir(), "receipt-store-test-"));
        try {
            const store = createTempDirFileStore(root);
            await store.put("receipts/r1", BYTES, digest.copy().digest("hex"));
            // The key names a directory, which the read refuses.
            await expect(store.get("receipts")).rejects.toThrow();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it("refuses bytes that miss their hash and writes nothing", async () => {
        const root = await mkdtemp(join(tmpdir(), "receipt-store-test-"));
        try {
            const store = createTempDirFileStore(root);
            await expect(store.put("mail-items/b", BYTES, "00")).rejects.toThrow("SHA-256");
            expect(await store.get("mail-items/b")).toBeNull();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
