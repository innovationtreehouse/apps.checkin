/**
 * During a rolling deploy the previous release keeps reading and writing
 * `received_receipt_line_statuses.recognition_status` after it becomes an enum. These run the SQL
 * that release's Prisma client emits for the column, with plain string args and no casts, through
 * the same driver adapter against the migrated column.
 */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import type { RecognitionStatus } from "../../db/schema";
import { describeDb } from "../helpers/db";
import { clearAll, configure, makeLineStatus, makeReceipt } from "../helpers/setup";

const T = `"public"."received_receipt_line_statuses"`;
const RECEIPTS = `"public"."received_receipts"`;
const NOW = "2026-12-01T11:00:00.000Z";
const GTIN = "0000000000017";
const STATUSES: RecognitionStatus[] = ["unrecognized", "recognized", "provisional", "non_inventory"];

type Row = { id: number; recognition_status: unknown };
const select = (sql: string, ...args: unknown[]) => db.$queryRawUnsafe<Row[]>(sql, ...args);
const write = (sql: string, ...args: unknown[]) => db.$executeRawUnsafe(sql, ...args);
const statusOf = async (id: number) => (await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id } })).recognitionStatus;

const insert = (receiptId: number, lineItemId: number, status: string) => select(
  `INSERT INTO ${T} ("received_receipt_id","receipt_line_item_id","recognition_status","assigned_gtin13","provisional_item_gtin13","conversion_factor","conversion_version","stock_count","updated_at") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${T}."id", ${T}."recognition_status"`,
  receiptId, lineItemId, status, null, null, 1, 1, null, NOW,
);

beforeEach(async () => {
  await clearAll();
  configure();
});

describeDb("line recognition statuses read and written by the previous release's client", () => {
  it.each(STATUSES)("inserts %s and reads it back as a string", async (status) => {
    const { id: receiptId } = await makeReceipt();
    const [created] = await insert(receiptId, 1, status);
    expect(created.recognition_status).toBe(status);

    const found = await select(`SELECT ${T}."id", ${T}."recognition_status" FROM ${T} WHERE (${T}."id" = $1 AND 1=1) LIMIT $2 OFFSET $3`, created.id, 1, 0);
    expect(found).toEqual([{ id: created.id, recognition_status: status }]);
    expect(await statusOf(created.id)).toBe(status);
  });

  it("takes the default for a line written without a status", async () => {
    const { id: receiptId } = await makeReceipt();
    const [created] = await select(
      `INSERT INTO ${T} ("received_receipt_id","receipt_line_item_id") VALUES ($1,$2) RETURNING ${T}."id", ${T}."recognition_status"`,
      receiptId, 1,
    );
    expect(created.recognition_status).toBe("unrecognized");
  });

  it("refuses a status outside the enum, on insert and on update", async () => {
    const { id: receiptId } = await makeReceipt();
    await expect(insert(receiptId, 1, "ignored")).rejects.toThrow();
    expect(await db.receivedReceiptLineStatus.count()).toBe(0);

    const line = await makeLineStatus(receiptId, { recognitionStatus: "unrecognized" });
    await expect(write(`UPDATE ${T} SET "recognition_status" = $1 WHERE ${T}."id" = $2`, "ignored", line.id)).rejects.toThrow();
    expect(await statusOf(line.id)).toBe("unrecognized");
  });

  it("filters a receipt's lines by status, and by every status but one", async () => {
    const { id: receiptId } = await makeReceipt({ lineCount: STATUSES.length });
    for (const [i, status] of STATUSES.entries()) await insert(receiptId, i + 1, status);

    const undecided = await select(
      `SELECT ${T}."id", ${T}."recognition_status" FROM ${T} WHERE (${T}."received_receipt_id" = $1 AND ${T}."recognition_status" = $2) OFFSET $3`,
      receiptId, "unrecognized", 0,
    );
    expect(undecided.map((r) => r.recognition_status)).toEqual(["unrecognized"]);

    const inventory = await select(
      `SELECT ${T}."id", ${T}."recognition_status" FROM ${T} WHERE (${T}."received_receipt_id" = $1 AND ${T}."recognition_status" <> $2) ORDER BY ${T}."receipt_line_item_id" ASC OFFSET $3`,
      receiptId, "non_inventory", 0,
    );
    expect(inventory.map((r) => r.recognition_status)).toEqual(["unrecognized", "recognized", "provisional"]);
  });

  it("matches a line only while it is undecided and its receipt is in mapping", async () => {
    const match = (id: number) => write(
      `UPDATE ${T} SET "recognition_status" = $1, "assigned_gtin13" = $2, "updated_at" = $3 WHERE (${T}."id" = $4 AND ${T}."recognition_status" = $5 AND EXISTS(SELECT "t0"."id" FROM ${RECEIPTS} AS "t0" WHERE ("t0"."state" IN ($6) AND (${T}."received_receipt_id") = ("t0"."id") AND "t0"."id" IS NOT NULL)))`,
      "recognized", GTIN, NOW, id, "unrecognized", "pending_review",
    );
    const line = await makeLineStatus((await makeReceipt()).id, { recognitionStatus: "unrecognized" });
    expect(await match(line.id)).toBe(1);
    expect(await match(line.id)).toBe(0);
    expect(await statusOf(line.id)).toBe("recognized");

    const sent = await makeLineStatus((await makeReceipt({ state: "applying" })).id, { recognitionStatus: "unrecognized" });
    expect(await match(sent.id)).toBe(0);
    expect(await statusOf(sent.id)).toBe("unrecognized");
  });
});
