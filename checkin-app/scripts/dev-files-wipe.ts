import { S3Client } from "@aws-sdk/client-s3";
import { config } from "../src/lib/config";
import { describeFilesWipeError, emptyDevReceiptBucket, s3BucketVersions } from "../src/lib/dev/filesWipe";

/**
 * Empties the dev receipt-files bucket, every version included, for the full reset (db-rebuild-dev.yml).
 *
 *   node checkin-app/dev-files-wipe.mjs      (dev, one-off task in the image, as the dev task role)
 */
emptyDevReceiptBucket(s3BucketVersions(new S3Client({ region: config.awsRegion() })), config.checkinEnv(), config.receiptFilesBucket() ?? undefined)
    .then((deleted) => {
        console.log(`dev-files-wipe: deleted ${deleted} object versions and delete markers; the bucket lists empty`);
        process.exit(0);
    })
    .catch((error: unknown) => {
        console.error(`dev-files-wipe failed: ${describeFilesWipeError(error)}`);
        process.exit(1);
    });
