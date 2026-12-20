import { DeleteObjectsCommand, ListObjectVersionsCommand, type S3Client } from "@aws-sdk/client-s3";

/** The dev receipt-files bucket's name: `checkin-receipt-files-dev-<account id>`. */
const DEV_RECEIPT_BUCKET = /^checkin-receipt-files-dev-\d{12}$/;

export class DevFilesWipeRefused extends Error {}

export interface ObjectVersion {
    Key: string;
    VersionId?: string;
}

export interface BucketVersions {
    /** Up to a page of versions and delete markers, from the start of the bucket. */
    list(bucket: string): Promise<ObjectVersion[]>;
    /** Deletes each version; returns the error code of every delete S3 refused. */
    remove(bucket: string, versions: ObjectVersion[]): Promise<string[]>;
}

export function s3BucketVersions(s3: S3Client): BucketVersions {
    return {
        async list(bucket) {
            const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, MaxKeys: 1000 }));
            return [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].flatMap((v) => (v.Key ? [{ Key: v.Key, VersionId: v.VersionId }] : []));
        },
        async remove(bucket, versions) {
            const result = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: versions, Quiet: true } }));
            return (result.Errors ?? []).map((e) => e.Code ?? "unknown");
        },
    };
}

/**
 * Deletes every object version and delete marker in the dev receipt-files bucket
 * (docs/in-design/DEV_RESET.md, "Clean-out"), and returns once the bucket lists empty.
 * Returns how many versions and markers it deleted.
 */
export async function emptyDevReceiptBucket(versions: BucketVersions, env: string, bucket: string | undefined): Promise<number> {
    if (env !== "dev") throw new DevFilesWipeRefused(`refusing: CHECKIN_ENV is ${env}, not dev`);
    if (!bucket || !DEV_RECEIPT_BUCKET.test(bucket)) throw new DevFilesWipeRefused("refusing: the bucket is not the dev receipt-files bucket");

    let deleted = 0;
    // Each pass lists from the start: what the last pass deleted no longer lists, so an empty page means an empty bucket.
    for (;;) {
        const page = await versions.list(bucket);
        if (page.length === 0) return deleted;
        const refused = await versions.remove(bucket, page);
        if (refused.length > 0) throw new Error(`${refused.length} of ${page.length} deletes failed (${[...new Set(refused)].join(", ")})`);
        deleted += page.length;
    }
}

/** Says what a failure means for the reset, without echoing the request. */
export function describeFilesWipeError(error: unknown): string {
    if (error instanceof DevFilesWipeRefused) return error.message;
    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : String(error);
    if (name === "AccessDenied" || message.includes("AccessDenied")) {
        return "access denied: the dev task role lacks the reset's delete grant on the receipt-files bucket (DEV_RESET PR 3)";
    }
    return message;
}
