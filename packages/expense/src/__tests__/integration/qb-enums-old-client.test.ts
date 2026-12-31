/**
 * During a rolling deploy the previous release keeps reading and writing the QuickBooks match state
 * and entry type after those columns become enums. These run the SQL that release's client emits,
 * with plain string args and no casts, through the same driver adapter against the migrated columns.
 */
import { randomUUID } from "node:crypto";
import { it, expect } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { ORG, seedExpense } from "../helpers/seed";

const EXPENSES = `"public"."expenses"`;
const LINES = `"public"."expense_line_items"`;
const EXCLUSIONS = `"public"."qb_match_exclusion"`;
const CLAIMS = `"public"."qb_claim"`;

type Row = Record<string, unknown>;

/** Inserts one row and returns the `returning` column of what was written; nothing when a conflict skips it. */
function insert(table: string, cols: Row, returning: string, onConflict = ""): Promise<Row[]> {
  const names = Object.keys(cols).map((c) => `"${c}"`).join(",");
  const params = Object.keys(cols).map((_, i) => `$${i + 1}`).join(",");
  return db.$queryRawUnsafe<Row[]>(`INSERT INTO ${table} (${names}) VALUES (${params}) ${onConflict} RETURNING ${table}."${returning}"`, ...Object.values(cols));
}

const expense = async (): Promise<Row> => ({ id: randomUUID(), org_id: ORG, submitter_id: 1, receipt_total_cents: 100, submitted_at: new Date() });
const line = async (): Promise<Row> => ({
  expense_id: await seedExpense(), receipt_line_item_id: 1, line_number: 1, description: "Widget", unit_price_cents: 100, total_price_cents: 100,
});
const exclusion = async (): Promise<Row> => ({ org_id: ORG, qb_txn_id: "42", reason: "personal charge", excluded_by_user_id: 1 });
const claim = async (): Promise<Row> => ({ org_id: ORG, qb_txn_id: "42" });

const MATCH_STATES = [
  { table: EXPENSES, column: "qb_match_state", row: expense, first: "POSTING", second: "NEEDS_FINANCE", stray: "BEFORE_LINE" },
  { table: LINES, column: "qb_match_state", row: line, first: "UNMATCHED", second: "MATCHED", stray: "BEFORE_LINE" },
];
const NULLABLE_ENTITIES = [
  { table: EXPENSES, column: "qb_txn_entity", row: expense, first: "Bill", second: "Purchase", stray: "JournalEntry" },
  { table: LINES, column: "qb_txn_entity", row: line, first: "Bill", second: "Purchase", stray: "JournalEntry" },
];
const COLUMNS = [
  ...MATCH_STATES,
  ...NULLABLE_ENTITIES,
  { table: EXCLUSIONS, column: "qb_txn_entity", row: exclusion, first: "Bill", second: "Purchase", stray: "JournalEntry" },
  { table: CLAIMS, column: "qb_txn_entity", row: claim, first: "Bill", second: "Purchase", stray: "JournalEntry" },
];

describeDb("QuickBooks match state and entry type columns used by the previous release's client", () => {
  it.each(COLUMNS)("$table $column: inserts, filters and updates with plain string args, and reads the value back as a string", async ({ table, column, row, first, second }) => {
    expect(await insert(table, { ...(await row()), [column]: first }, column)).toEqual([{ [column]: first }]);

    const found = await db.$queryRawUnsafe<Row[]>(
      `SELECT ${table}."${column}" FROM ${table} WHERE ${table}."${column}" IN ($1,$2) OFFSET $3`,
      first, second, 0,
    );
    expect(found).toEqual([{ [column]: first }]);

    const updated = await db.$executeRawUnsafe(`UPDATE ${table} SET "${column}" = $1 WHERE ${table}."${column}" = $2`, second, first);
    expect(updated).toBe(1);

    const left = await db.$queryRawUnsafe<Row[]>(`SELECT ${table}."${column}" FROM ${table} WHERE ${table}."${column}" NOT IN ($1)`, first);
    expect(left).toEqual([{ [column]: second }]);
  });

  it.each(COLUMNS)("$table $column: refuses a value outside the enum", async ({ table, column, row, stray }) => {
    const cols = { ...(await row()), [column]: stray };
    await expect(insert(table, cols, column)).rejects.toThrow();
  });

  it.each(MATCH_STATES)("$table: a row written without a match state is UNMATCHED", async ({ table, column, row }) => {
    expect(await insert(table, await row(), column)).toEqual([{ [column]: "UNMATCHED" }]);
  });

  it.each(NULLABLE_ENTITIES)("$table: stores no entry type as null", async ({ table, column, row }) => {
    expect(await insert(table, { ...(await row()), [column]: null }, column)).toEqual([{ [column]: null }]);
  });

  it("claims an entry once per type", async () => {
    const claimed = async (entity: string) => (await insert(CLAIMS, { ...(await claim()), qb_txn_entity: entity }, "id", "ON CONFLICT DO NOTHING")).length;
    expect(await claimed("Purchase")).toBe(1);
    expect(await claimed("Purchase")).toBe(0);
    expect(await claimed("Bill")).toBe(1);
  });
});
