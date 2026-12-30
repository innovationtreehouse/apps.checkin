/**
 * During a rolling deploy the previous release keeps writing payout_reconciliations after its status
 * column becomes an enum. These run the SQL that release's Prisma client emits, with plain string
 * args and no casts, through the same driver adapter against the migrated column.
 */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { clearAll, ORG_A } from "../helpers/fixtures";

const T = `"public"."payout_reconciliations"`;

function insert(status: string, payoutGid = "old-client") {
  return db.$queryRawUnsafe<{ id: number; status: unknown }[]>(
    `INSERT INTO ${T} ("org_id","source","payout_gid","payout_date","payout_net_cents","status","created_at","updated_at") VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${T}."id", ${T}."status"`,
    ORG_A, "shopify", payoutGid, "2026-10-01", 500, status, new Date(), new Date(),
  );
}

beforeEach(clearAll);

describeDb("payout_reconciliations.status written by the previous release's client", () => {
  it("inserts, filters, updates and groups with plain string args, and reads the status back as a string", async () => {
    expect((await insert("WAITING"))[0].status).toBe("WAITING");

    const found = await db.$queryRawUnsafe<{ id: number }[]>(
      `SELECT ${T}."id", ${T}."status" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."status" IN ($2,$3)) OFFSET $4`,
      ORG_A, "WAITING", "OPEN", 0,
    );
    expect(found).toHaveLength(1);

    const updated = await db.$executeRawUnsafe(
      `UPDATE ${T} SET "status" = $1, "updated_at" = $2 WHERE (${T}."org_id" = $3 AND ${T}."status" = $4)`,
      "POSTED", new Date(), ORG_A, "WAITING",
    );
    expect(updated).toBe(1);

    const grouped = await db.$queryRawUnsafe<{ status: unknown }[]>(
      `SELECT COUNT(*) AS "_count$_all", ${T}."status" FROM ${T} WHERE ${T}."status" NOT IN ($1,$2) GROUP BY ${T}."status" OFFSET $3`,
      "WAITING", "OPEN", 0,
    );
    expect(grouped.map((r) => r.status)).toEqual(["POSTED"]);

    expect((await db.payoutReconciliation.findFirstOrThrow()).status).toBe("POSTED");
  });

  it("refuses a value outside the enum", async () => {
    await expect(insert("waiting", "other")).rejects.toThrow();
  });
});
