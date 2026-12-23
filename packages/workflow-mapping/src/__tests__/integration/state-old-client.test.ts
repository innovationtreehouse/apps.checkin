/**
 * During a rolling deploy the previous release keeps reading and writing `received_receipts.state`
 * after it becomes an enum. These run the SQL that release's Prisma client emits for the table, with
 * plain string args and no casts, through the same driver adapter against the migrated column.
 */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import type { ReceivedReceiptState } from "../../db/schema";
import { describeDb } from "../helpers/db";
import { OTHER_ORG_ID, TEST_ORG_ID, clearAll, configure, makeLineStatus, makeReceipt } from "../helpers/setup";

const T = `"public"."received_receipts"`;
const LINES = `"public"."received_receipt_line_statuses"`;
const CLAIM = "2026-12-01T10:00:00.000Z";
const LOADED = "2026-12-01T09:00:00.000Z";
const NOW = "2026-12-01T11:00:00.000Z";

type Row = { id: number; state: unknown };
const select = (sql: string, ...args: unknown[]) => db.$queryRawUnsafe<Row[]>(sql, ...args);
const write = (sql: string, ...args: unknown[]) => db.$executeRawUnsafe(sql, ...args);
const row = (id: number) => db.receivedReceipt.findUniqueOrThrow({ where: { id } });

/** A receipt in `state`, claimed at CLAIM and last written at LOADED. */
async function receiptIn(state: ReceivedReceiptState): Promise<number> {
  const { id } = await makeReceipt({ state });
  await db.receivedReceipt.update({ where: { id }, data: { applyClaimedAt: CLAIM, updatedAt: LOADED } });
  return id;
}

const insert = (receiptId: string, state: string) => select(
  `INSERT INTO ${T} ("org_id","receipt_id","state","receipt_json","apply_sweep_attempts","matching_pending_since","matching_pending_reason","created_at","updated_at") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${T}."id", ${T}."state"`,
  TEST_ORG_ID, receiptId, state, "{}", 0, null, null, NOW, NOW,
);

beforeEach(async () => {
  await clearAll();
  configure();
});

describeDb("received receipts read by the previous release's client", () => {
  it("creates in either start state and reads the state back as a string", async () => {
    const [mapping] = await insert("old-client-1", "pending_review");
    const [applying] = await insert("old-client-2", "applying");
    expect([mapping.state, applying.state]).toEqual(["pending_review", "applying"]);

    const found = await select(`SELECT ${T}."id", ${T}."state" FROM ${T} WHERE (${T}."id" = $1 AND 1=1) LIMIT $2 OFFSET $3`, applying.id, 1, 0);
    expect(found).toEqual([{ id: applying.id, state: "applying" }]);
  });

  it("takes the default for a row written without a state", async () => {
    const [created] = await select(
      `INSERT INTO ${T} ("org_id","receipt_id","receipt_json") VALUES ($1,$2,$3) RETURNING ${T}."id", ${T}."state"`,
      TEST_ORG_ID, "old-client-default", "{}",
    );
    expect(created.state).toBe("pending_review");
  });

  it("refuses a state outside the enum", async () => {
    await expect(insert("old-client-stray", "legacy_state")).rejects.toThrow();
    expect(await db.receivedReceipt.count()).toBe(0);
  });

  it("filters a queue and counts by state", async () => {
    const mapping = await receiptIn("pending_review");
    const applying = await receiptIn("applying");
    await receiptIn("resolved");
    await makeReceipt({ state: "applying", orgId: OTHER_ORG_ID });

    const queue = await select(
      `SELECT ${T}."id", ${T}."state" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."state" IN ($2,$3)) ORDER BY ${T}."created_at" DESC OFFSET $4`,
      TEST_ORG_ID, "pending_review", "applying", 0,
    );
    expect(queue.map((r) => r.id).sort((a, b) => a - b)).toEqual([mapping, applying]);

    const counts = await select(
      `SELECT COUNT(*) AS "_count$_all", ${T}."state" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."state" IN ($2,$3,$4)) GROUP BY ${T}."state" OFFSET $5`,
      TEST_ORG_ID, "pending_review", "applying", "apply_failed", 0,
    );
    expect(counts.map((r) => r.state).sort()).toEqual(["applying", "pending_review"]);
  });

  it("finds receipts for the sweep and the stuck list", async () => {
    const applying = await receiptIn("applying");
    const failed = await receiptIn("apply_failed");
    const recorded = await receiptIn("applying");
    await db.receivedReceipt.update({ where: { id: recorded }, data: { applyFirstFailedAt: CLAIM } });
    await receiptIn("resolved");

    const swept = await select(
      `SELECT ${T}."id", ${T}."org_id", ${T}."receipt_json" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."state" = $2 AND ${T}."apply_first_failed_at" IS NULL AND ((${T}."apply_claimed_at" IS NULL AND ${T}."updated_at" < $3) OR ${T}."apply_claimed_at" < $4)) ORDER BY ${T}."id" ASC LIMIT $5 OFFSET $6`,
      TEST_ORG_ID, "applying", NOW, NOW, 10, 0,
    );
    expect(swept.map((r) => r.id)).toEqual([applying]);

    const stuck = await select(
      `SELECT ${T}."id", ${T}."receipt_id", ${T}."apply_first_failed_at", ${T}."updated_at" FROM ${T} WHERE (${T}."org_id" = $1 AND (${T}."state" = $2 OR (${T}."state" = $3 AND ${T}."apply_first_failed_at" IS NOT NULL))) OFFSET $4`,
      TEST_ORG_ID, "apply_failed", "applying", 0,
    );
    expect(stuck.map((r) => r.id).sort((a, b) => a - b)).toEqual([failed, recorded]);
  });
});

describeDb("received receipts written by the previous release's client", () => {
  it("takes the apply lease once, and releases only its own", async () => {
    const { id } = await makeReceipt({ state: "applying" });
    const claim = () => write(
      `UPDATE ${T} SET "apply_claimed_at" = $1, "updated_at" = $2 WHERE (${T}."id" = $3 AND ${T}."state" = $4 AND (${T}."apply_claimed_at" IS NULL OR ${T}."apply_claimed_at" < $5))`,
      CLAIM, NOW, id, "applying", LOADED,
    );
    expect(await claim()).toBe(1);
    expect(await claim()).toBe(0);

    const release = (claimedAt: string) => write(
      `UPDATE ${T} SET "apply_claimed_at" = $1, "updated_at" = $2 WHERE (${T}."id" = $3 AND ${T}."apply_claimed_at" = $4)`,
      null, NOW, id, claimedAt,
    );
    expect(await release(LOADED)).toBe(0);
    expect(await release(CLAIM)).toBe(1);
  });

  type Cas = { name: string; from: ReceivedReceiptState; to: ReceivedReceiptState; run: (id: number, guard: string) => Promise<number>; guard: string | null };
  const MOVES: Cas[] = [
    {
      name: "settle resolved", from: "applying", to: "resolved", guard: CLAIM,
      run: (id, claimedAt) => write(
        `UPDATE ${T} SET "state" = $1, "validation_notes" = $2, "apply_first_failed_at" = $3, "updated_at" = $4 WHERE (${T}."id" = $5 AND ${T}."state" = $6 AND ${T}."apply_claimed_at" = $7)`,
        "resolved", null, null, NOW, id, "applying", claimedAt,
      ),
    },
    {
      name: "settle failed", from: "applying", to: "apply_failed", guard: CLAIM,
      run: (id, claimedAt) => write(
        `UPDATE ${T} SET "state" = $1, "validation_notes" = $2, "updated_at" = $3 WHERE (${T}."id" = $4 AND ${T}."state" = $5 AND ${T}."apply_claimed_at" = $6)`,
        "apply_failed", "expense down", NOW, id, "applying", claimedAt,
      ),
    },
    {
      name: "settle with a lost inventory stamp", from: "applying", to: "applying", guard: CLAIM,
      run: (id, claimedAt) => write(
        `UPDATE ${T} SET "inventory_unconfirmed_at" = $1, "validation_notes" = $2, "updated_at" = $3 WHERE (${T}."id" = $4 AND ${T}."state" = $5 AND ${T}."apply_claimed_at" = $6)`,
        NOW, "stamp lost", NOW, id, "applying", claimedAt,
      ),
    },
    {
      name: "proceed", from: "pending_review", to: "applying", guard: null,
      run: (id) => write(
        `UPDATE ${T} SET "state" = $1, "matching_pending_since" = $2, "updated_at" = $3 WHERE (${T}."id" = $4 AND ${T}."state" = $5)`,
        "applying", null, NOW, id, "pending_review",
      ),
    },
    {
      name: "retry", from: "apply_failed", to: "applying", guard: LOADED,
      run: (id, updatedAt) => write(
        `UPDATE ${T} SET "state" = $1, "updated_at" = $2 WHERE (${T}."id" = $3 AND ${T}."state" = $4 AND ${T}."updated_at" = $5)`,
        "applying", NOW, id, "apply_failed", updatedAt,
      ),
    },
    {
      name: "close out", from: "apply_failed", to: "closed_by_hand", guard: LOADED,
      run: (id, updatedAt) => write(
        `UPDATE ${T} SET "state" = $1, "validation_notes" = $2, "apply_first_failed_at" = $3, "updated_at" = $4 WHERE (${T}."id" = $5 AND ${T}."state" = $6 AND ${T}."updated_at" = $7)`,
        "closed_by_hand", "entered by hand", null, NOW, id, "apply_failed", updatedAt,
      ),
    },
  ];

  it.each(MOVES)("$name: writes from its own state only, and only while its guard holds", async ({ from, to, run, guard }) => {
    const elsewhere = await receiptIn("resolved");
    expect(await run(elsewhere, guard ?? "")).toBe(0);
    expect((await row(elsewhere)).state).toBe("resolved");

    const id = await receiptIn(from);
    if (guard !== null) expect(await run(id, NOW)).toBe(0);
    expect((await row(id)).state).toBe(from);

    expect(await run(id, guard ?? "")).toBe(1);
    expect((await row(id)).state).toBe(to);
  });

  it("stamps a leg and reads the state back as a string", async () => {
    const id = await receiptIn("applying");
    const stamped = await select(
      `UPDATE ${T} SET "expense_applied_at" = $1, "updated_at" = $2 WHERE (${T}."id" = $3 AND 1=1) RETURNING ${T}."id", ${T}."state"`,
      NOW, NOW, id,
    );
    expect(stamped).toEqual([{ id, state: "applying" }]);
  });

  it("edits a line only while its receipt is in mapping", async () => {
    const edit = (lineId: number) => write(
      `UPDATE ${LINES} SET "recognition_status" = $1, "updated_at" = $2 WHERE (${LINES}."id" = $3 AND EXISTS(SELECT "t0"."id" FROM ${T} AS "t0" WHERE ("t0"."state" IN ($4) AND (${LINES}."received_receipt_id") = ("t0"."id") AND "t0"."id" IS NOT NULL)))`,
      "non_inventory", NOW, lineId, "pending_review",
    );
    const open = await makeLineStatus(await receiptIn("pending_review"));
    const sent = await makeLineStatus(await receiptIn("applying"));
    expect(await edit(open.id)).toBe(1);
    expect(await edit(sent.id)).toBe(0);
  });
});
