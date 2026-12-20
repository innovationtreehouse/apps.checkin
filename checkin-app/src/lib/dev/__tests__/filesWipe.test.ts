/**
 * @jest-environment node
 */
import { describeFilesWipeError, DevFilesWipeRefused, emptyDevReceiptBucket, type BucketVersions, type ObjectVersion } from "../filesWipe";

const DEV_BUCKET = "checkin-receipt-files-dev-123456789012";

// A versioned bucket that lists two entries a page; each version and delete marker is one entry.
function fakeBucket(entries: ObjectVersion[], refusal?: string) {
    const left = [...entries];
    const versions = {
        list: jest.fn(async () => left.slice(0, 2)),
        remove: jest.fn(async (_bucket: string, page: ObjectVersion[]) => {
            if (refusal) return page.map(() => refusal);
            for (const v of page) left.splice(left.findIndex((e) => e.VersionId === v.VersionId), 1);
            return [];
        }),
    } satisfies BucketVersions;
    return { versions, left };
}

it("deletes every version and delete marker until the bucket lists empty", async () => {
    const bucket = fakeBucket([
        { Key: "receipts/a", VersionId: "1" },
        { Key: "receipts/a", VersionId: "2" },
        { Key: "receipts/a", VersionId: "3" },
        { Key: "mail-raw/b", VersionId: "4" },
    ]);
    await expect(emptyDevReceiptBucket(bucket.versions, "dev", DEV_BUCKET)).resolves.toBe(4);
    expect(bucket.left).toEqual([]);
});

it.each([
    ["prod", DEV_BUCKET],
    ["local", DEV_BUCKET],
    ["dev", "checkin-receipt-files-prod-123456789012"],
    ["dev", undefined],
])("refuses CHECKIN_ENV=%s with bucket %s before touching S3", async (env, name) => {
    const bucket = fakeBucket([{ Key: "receipts/a", VersionId: "1" }]);
    await expect(emptyDevReceiptBucket(bucket.versions, env, name)).rejects.toBeInstanceOf(DevFilesWipeRefused);
    expect(bucket.versions.list).not.toHaveBeenCalled();
});

it("fails when S3 refuses a delete, and names the missing grant on AccessDenied", async () => {
    const bucket = fakeBucket([{ Key: "receipts/a", VersionId: "1" }], "AccessDenied");
    const error = await emptyDevReceiptBucket(bucket.versions, "dev", DEV_BUCKET).catch((e: unknown) => e);
    expect(describeFilesWipeError(error)).toMatch(/lacks the reset's delete grant/);
});
