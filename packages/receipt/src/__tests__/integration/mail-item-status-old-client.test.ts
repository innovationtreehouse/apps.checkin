/**
 * During a rolling deploy the previous release keeps writing receipt_mail_items after its status
 * column becomes an enum. These run the SQL that release's Prisma client emits, with plain string
 * args and no casts, through the same driver adapter against the migrated column.
 */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { getPrisma } from "../../db";
import { clearAll, TEST_ORG_ID } from "../helpers/setup";

const T = `"public"."receipt_mail_items"`;
const db = () => getPrisma();

function insert(status: string, hash = "old-client") {
  return db().$queryRawUnsafe<{ id: number; status: unknown }[]>(
    `INSERT INTO ${T} ("org_id","gmail_message_id","attachment_hash","received_at","sender_address","status","created_at") VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${T}."id", ${T}."status"`,
    TEST_ORG_ID, "old-client", hash, new Date(), "sender@elsewhere.test", status, new Date(),
  );
}

beforeEach(clearAll);

describeDb("receipt_mail_items.status written by the previous release's client", () => {
  it("inserts, filters, updates and groups with plain string args, and reads the status back as a string", async () => {
    expect((await insert("held"))[0].status).toBe("held");

    const found = await db().$queryRawUnsafe<{ id: number }[]>(
      `SELECT ${T}."id", ${T}."status" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."status" IN ($2,$3)) OFFSET $4`,
      TEST_ORG_ID, "held", "deferred", 0,
    );
    expect(found).toHaveLength(1);

    const updated = await db().$executeRawUnsafe(
      `UPDATE ${T} SET "status" = $1 WHERE (${T}."org_id" = $2 AND ${T}."status" = $3)`,
      "discarded", TEST_ORG_ID, "held",
    );
    expect(updated).toBe(1);

    const grouped = await db().$queryRawUnsafe<{ status: unknown }[]>(
      `SELECT COUNT(*) AS "_count$_all", ${T}."status" FROM ${T} WHERE ${T}."status" NOT IN ($1,$2) GROUP BY ${T}."status" OFFSET $3`,
      "held", "deferred", 0,
    );
    expect(grouped.map((r) => r.status)).toEqual(["discarded"]);

    expect((await db().receiptMailItem.findFirstOrThrow()).status).toBe("discarded");
  });

  it("refuses a value outside the enum", async () => {
    await expect(insert("HELD", "other")).rejects.toThrow();
  });
});
