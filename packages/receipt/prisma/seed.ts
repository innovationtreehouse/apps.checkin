/**
 * Receipt dev/flow seed: mail items in finance's queue, for the mail page and its flow test
 * (checkin-app/flow-tests/receipt-mail.flow.test.ts), which finds each by its sender address. Idempotent, so a re-run is safe.
 *
 * Each item's file goes where checkin's local file store reads it: the temp-dir store in
 * checkin-app/src/lib/receipt/fileStore.ts, which keeps an object at <tmpdir>/checkin-receipt-files/<key>.
 * The seed runs on the same machine as the server, so both see the same temp dir.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as dotenv from "dotenv";
import { getPrisma } from "../src/db";
import { ReceiptMailItemStatus } from "../src/generated/prisma/enums";

dotenv.config();

// The org id the host injects; rows stamped with any other id are invisible to the routes.
const ORG_ID = "treehouse";
const FILE_ROOT = join(tmpdir(), "checkin-receipt-files");

interface SeedMailItem {
  sender: string;
  status: ReceiptMailItemStatus;
  holdReason: string;
  dmarcVerdict: string;
}

/** The flow test finds each by its sender. */
const SEED_MAIL_ITEMS: SeedMailItem[] = [
  // Held from a sender who passed the sender check but is no submitter: finance assigns it.
  { sender: "seed-mail-assign@example.org", status: ReceiptMailItemStatus.held, holdReason: "not_a_submitter", dmarcVerdict: "pass" },
  // Held from a sender who passed the sender check but is no submitter: finance discards it.
  { sender: "seed-mail-discard@example.org", status: ReceiptMailItemStatus.held, holdReason: "not_a_submitter", dmarcVerdict: "pass" },
  // Held from a sender who failed the sender check; no journey acts on it, so it stays held.
  { sender: "seed-mail-unverified@example.org", status: ReceiptMailItemStatus.held, holdReason: "unverified_sender", dmarcVerdict: "fail" },
  // Put off by its sender's daily limit: finance releases it as theirs. The sender is checkin's
  // local seed persona with a verified sign-in (seedReceiptMailSubmitter in its seed-helpers.ts).
  { sender: "receipt.mail.submitter@example.com", status: ReceiptMailItemStatus.deferred, holdReason: "not_a_submitter", dmarcVerdict: "pass" },
];

async function main(): Promise<void> {
  // Fixture rows must never reach a live mailbox queue; only the local/flow env seeds.
  if (process.env.CHECKIN_ENV !== "local") {
    throw new Error(`Refusing to seed receipt: CHECKIN_ENV is "${process.env.CHECKIN_ENV ?? ""}", not "local".`);
  }
  if (!process.env.RECEIPT_DATABASE_URL) throw new Error("RECEIPT_DATABASE_URL is not set — the receipt seed needs a database.");
  const db = getPrisma();
  // Fresh mail, so no age warning or auto-discard counts against it during a run.
  const now = new Date();

  for (const item of SEED_MAIL_ITEMS) {
    const name = item.sender.split("@")[0].replaceAll(".", "-");
    const bytes = Buffer.from(`TEST-Seed Hardware\nReceipt for ${name}\nWidget 1 x 10.00\nTotal 10.00\n`);
    const attachmentHash = createHash("sha256").update(bytes).digest("hex");
    const gmailMessageId = `seed-${name}`;
    if (await db.receiptMailItem.findUnique({ where: { gmailMessageId_attachmentHash: { gmailMessageId, attachmentHash } } })) continue;

    const fileKey = `mail-items/seed-${name}`;
    const path = join(FILE_ROOT, fileKey);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    await db.receiptMailItem.create({
      data: {
        orgId: ORG_ID,
        gmailMessageId,
        attachmentHash,
        receivedAt: now,
        senderAddress: item.sender,
        status: item.status,
        holdReason: item.holdReason,
        dmarcVerdict: item.dmarcVerdict,
        fileKey,
        fileSize: bytes.length,
        mimeType: "text/plain",
        heldAt: item.status === ReceiptMailItemStatus.held ? now : null,
      },
    });
  }
  console.log(`receipt: seeded ${SEED_MAIL_ITEMS.length} mail items`);
}

main()
  .then(() => getPrisma().$disconnect())
  .catch(async (err: unknown) => {
    console.error(err);
    await getPrisma().$disconnect();
    process.exit(1);
  });
