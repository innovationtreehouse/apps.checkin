/**
 * During a rolling deploy the previous release keeps writing disbursement_holds after its status
 * column becomes an enum. These run the SQL that release's Prisma client emits, with plain string
 * args and no casts, through the same driver adapter against the migrated column.
 */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db, getPrisma } from "../../db";
import { makeFile, makeTransaction, TEST_ORG_ID } from "../helpers/factories";

const T = `"public"."disbursement_holds"`;
let transactionId: number;

function insert(status: string) {
  return db.$queryRawUnsafe<{ id: number; status: unknown }[]>(
    `INSERT INTO ${T} ("org_id","disbursement_id","transaction_id","reason","matched_rows","status","created_at") VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${T}."id", ${T}."status"`,
    TEST_ORG_ID, "old-client", transactionId, "NO_MATCH", "[]", status, new Date(),
  );
}

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.disbursementEvent.deleteMany({});
  await db.disbursementHold.deleteMany({});
  await getPrisma().disbursementSnapshot.deleteMany({});
  await db.transaction.deleteMany({});
  await db.uploadedFile.deleteMany({});
  const file = await makeFile(TEST_ORG_ID);
  transactionId = (await makeTransaction(TEST_ORG_ID, file.id, { disbursementId: "old-client" })).id;
});

describeDb("disbursement_holds.status written by the previous release's client", () => {
  it("inserts, filters, updates and groups with plain string args, and reads the status back as a string", async () => {
    expect((await insert("PENDING"))[0].status).toBe("PENDING");

    const found = await db.$queryRawUnsafe<{ id: number }[]>(
      `SELECT ${T}."id", ${T}."status" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."status" = $2) OFFSET $3`,
      TEST_ORG_ID, "PENDING", 0,
    );
    expect(found).toHaveLength(1);

    const updated = await db.$executeRawUnsafe(
      `UPDATE ${T} SET "status" = $1 WHERE (${T}."org_id" = $2 AND ${T}."status" = $3)`,
      "RESOLVED", TEST_ORG_ID, "PENDING",
    );
    expect(updated).toBe(1);

    const grouped = await db.$queryRawUnsafe<{ status: unknown }[]>(
      `SELECT COUNT(*) AS "_count$_all", ${T}."status" FROM ${T} WHERE ${T}."status" NOT IN ($1) GROUP BY ${T}."status" OFFSET $2`,
      "PENDING", 0,
    );
    expect(grouped.map((r) => r.status)).toEqual(["RESOLVED"]);

    expect((await db.disbursementHold.findFirstOrThrow()).status).toBe("RESOLVED");
  });

  it("refuses a value outside the enum", async () => {
    await expect(insert("pending")).rejects.toThrow();
  });
});
