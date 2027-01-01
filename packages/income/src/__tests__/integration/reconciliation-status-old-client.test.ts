/**
 * During a rolling deploy the previous release keeps writing payout_reconciliations after its status
 * and kind columns become enums. These run the SQL that release's Prisma client emits, with plain string
 * args and no casts, through the same driver adapter against the migrated columns.
 */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { RECON_KIND } from "../../lib/rules/reconciliation";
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

describeDb("payout_reconciliations.kind written by the previous release's client", () => {
  const RETURNING = `${T}."id", ${T}."kind"`;
  type Row = { id: number; kind: unknown };

  const insertKind = (kind: string | null, payoutGid: string) =>
    db.$queryRawUnsafe<Row[]>(
      `INSERT INTO ${T} ("org_id","source","payout_gid","payout_date","payout_net_cents","status","kind","created_at","updated_at") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${RETURNING}`,
      ORG_A, "shopify", payoutGid, "2026-10-01", 500, "OPEN", kind, new Date(), new Date(),
    );
  const updateKind = (id: number, kind: string | null) =>
    db.$queryRawUnsafe<Row[]>(
      `UPDATE ${T} SET "kind" = $1, "updated_at" = $2 WHERE (${T}."id" = $3 AND 1=1) RETURNING ${RETURNING}`,
      kind, new Date(), id,
    );
  const stored = async (id: number) => (await db.payoutReconciliation.findUniqueOrThrow({ where: { id } })).kind;

  it.each([...Object.values(RECON_KIND), null])("inserts %s with a plain string arg and reads it back unchanged", async (kind) => {
    const [row] = await insertKind(kind, "old-client");
    expect(row.kind).toBe(kind);
    expect(await stored(row.id)).toBe(kind);
  });

  it("filters by one kind and by a list with plain string args", async () => {
    const [failed] = await insertKind("POST_FAILED", "failed");
    const [overCap] = await insertKind("OVER_CAP", "over-cap");
    await insertKind("DRIFT", "drift");
    await insertKind(null, "no-kind");

    const one = await db.$queryRawUnsafe<Row[]>(
      `SELECT ${RETURNING} FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."status" = $2 AND ${T}."kind" = $3) LIMIT $4 OFFSET $5`,
      ORG_A, "OPEN", "POST_FAILED", 1, 0,
    );
    expect(one).toEqual([{ id: failed.id, kind: "POST_FAILED" }]);

    const list = await db.$queryRawUnsafe<Row[]>(
      `SELECT ${RETURNING} FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."status" = $2 AND ${T}."kind" IN ($3,$4)) ORDER BY ${T}."id" ASC OFFSET $5`,
      ORG_A, "OPEN", "POST_FAILED", "OVER_CAP", 0,
    );
    expect(list).toEqual([{ id: failed.id, kind: "POST_FAILED" }, { id: overCap.id, kind: "OVER_CAP" }]);
  });

  it("updates a kind to another one and to null", async () => {
    const [{ id }] = await insertKind("NO_DEPOSIT", "old-client");
    expect(await updateKind(id, "NEEDS_MAPPING")).toEqual([{ id, kind: "NEEDS_MAPPING" }]);
    expect(await stored(id)).toBe("NEEDS_MAPPING");
    expect(await updateKind(id, null)).toEqual([{ id, kind: null }]);
    expect(await stored(id)).toBeNull();
  });

  it("refuses a kind outside the enum, on insert and on update", async () => {
    await expect(insertKind("no_deposit", "other")).rejects.toThrow();
    expect(await db.payoutReconciliation.count()).toBe(0);

    const [{ id }] = await insertKind("NO_DEPOSIT", "old-client");
    await expect(updateKind(id, "no_deposit")).rejects.toThrow();
    expect(await stored(id)).toBe("NO_DEPOSIT");
  });
});
