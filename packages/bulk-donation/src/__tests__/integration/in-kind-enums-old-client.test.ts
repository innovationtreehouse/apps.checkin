/**
 * During a rolling deploy the previous release keeps reading and writing the in-kind tables after
 * their match state, source, side and decision columns become enums. These run the SQL that release's client
 * emits, with plain string args and no casts, through the same driver adapter against the migrated columns.
 */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { lockPosting } from "../../lib/in-kind-poster";
import { TEST_ORG_ID } from "../helpers/factories";

const GIFT = 7;
const POSTINGS = `"public"."in_kind_postings"`;
const BOOKINGS = `"public"."in_kind_bookings"`;
const LETTERS = `"public"."in_kind_donor_letters"`;
const RECEIPT_GIFTS = `"public"."in_kind_donations"`;
const MANUAL_GIFTS = `"public"."manual_in_kind_donations"`;

type Row = Record<string, unknown>;

/** Inserts one row and returns the `returning` column of what was written; nothing when a conflict skips it. */
function insert(table: string, cols: Row, returning: string, onConflict = ""): Promise<Row[]> {
  const names = Object.keys(cols).map((c) => `"${c}"`).join(",");
  const params = Object.keys(cols).map((_, i) => `$${i + 1}`).join(",");
  return db.$queryRawUnsafe<Row[]>(`INSERT INTO ${table} (${names}) VALUES (${params}) ${onConflict} RETURNING ${table}."${returning}"`, ...Object.values(cols));
}

const posting = (over: Row = {}): Row => ({ org_id: TEST_ORG_ID, source: "receipt", gift_id: GIFT, match_state: "POSTING", updated_at: new Date(), ...over });
const booking = (over: Row = {}): Row => ({ org_id: TEST_ORG_ID, source: "receipt", gift_id: GIFT, side: "journal", match_state: "CREATED", updated_at: new Date(), ...over });
const letter = (over: Row = {}): Row => ({ org_id: TEST_ORG_ID, source: "receipt", gift_id: GIFT, ...over });
const receiptGift = (over: Row = {}): Row => ({ org_id: TEST_ORG_ID, receipt_id: "r-1", ...over });
const manualGift = (over: Row = {}): Row => ({
  org_id: TEST_ORG_ID, donor_first_name: "Ada", donor_last_name: "Lovelace", donation_date: "2026-10-01", recorded_by_user_id: 1, ...over,
});

beforeEach(async () => {
  await db.inKindBooking.deleteMany({});
  await db.inKindPosting.deleteMany({});
  await db.inKindDonorLetter.deleteMany({});
  await db.inKindDonation.deleteMany({});
  await db.manualInKindDonation.deleteMany({});
});

const COLUMNS = [
  { table: POSTINGS, column: "match_state", row: posting, first: "POSTING", second: "NEEDS_FINANCE", stray: "WAITING" },
  { table: POSTINGS, column: "source", row: posting, first: "receipt", second: "manual", stray: "RECEIPT" },
  { table: BOOKINGS, column: "match_state", row: booking, first: "CREATED", second: "DRIFT", stray: "AMBIGUOUS" },
  { table: BOOKINGS, column: "source", row: booking, first: "receipt", second: "manual", stray: "RECEIPT" },
  { table: BOOKINGS, column: "side", row: booking, first: "journal", second: "expense", stray: "income" },
  { table: LETTERS, column: "source", row: letter, first: "receipt", second: "manual", stray: "RECEIPT" },
];

const GIFTS = [
  { table: RECEIPT_GIFTS, row: receiptGift },
  { table: MANUAL_GIFTS, row: manualGift },
];

describeDb("in-kind enum columns used by the previous release's client", () => {
  it.each(COLUMNS)("$table $column: inserts, filters and updates with plain string args, and reads the value back as a string", async ({ table, column, row, first, second }) => {
    expect(await insert(table, row({ [column]: first }), column)).toEqual([{ [column]: first }]);

    const found = await db.$queryRawUnsafe<Row[]>(
      `SELECT ${table}."${column}" FROM ${table} WHERE (${table}."org_id" = $1 AND ${table}."${column}" IN ($2,$3)) OFFSET $4`,
      TEST_ORG_ID, first, second, 0,
    );
    expect(found).toEqual([{ [column]: first }]);

    const updated = await db.$executeRawUnsafe(
      `UPDATE ${table} SET "${column}" = $1 WHERE (${table}."org_id" = $2 AND ${table}."${column}" = $3)`,
      second, TEST_ORG_ID, first,
    );
    expect(updated).toBe(1);

    const left = await db.$queryRawUnsafe<Row[]>(`SELECT ${table}."${column}" FROM ${table} WHERE ${table}."${column}" NOT IN ($1)`, first);
    expect(left).toEqual([{ [column]: second }]);
  });

  it.each(COLUMNS)("$table $column: refuses a value outside the enum", async ({ table, column, row, stray }) => {
    await expect(insert(table, row({ [column]: stray }), column)).rejects.toThrow();
  });

  it.each(GIFTS)("$table decision_outcome: decides an undecided gift once, filters with plain string args, and reads the value back as a string", async ({ table, row }) => {
    const [{ id }] = await insert(table, row(), "id");
    const column = `${table}."decision_outcome"`;
    const decide = (outcome: string) =>
      db.$executeRawUnsafe(`UPDATE ${table} SET "decision_outcome" = $1 WHERE (${table}."id" = $2 AND ${column} IS NULL)`, outcome, id);
    const select = (where: string, ...args: string[]) => db.$queryRawUnsafe<Row[]>(`SELECT ${column} FROM ${table} WHERE ${where}`, ...args);

    expect(await select(`${column} IS NULL`)).toEqual([{ decision_outcome: null }]);
    expect(await decide("ACCEPTED")).toBe(1);
    expect(await decide("REFUSED")).toBe(0);

    expect(await select(`${column} IS NULL`)).toEqual([]);
    expect(await select(`${column} = $1`, "ACCEPTED")).toEqual([{ decision_outcome: "ACCEPTED" }]);
    expect(await select(`${column} NOT IN ($1,$2)`, "REFUSED", "RETURNED")).toEqual([{ decision_outcome: "ACCEPTED" }]);
    expect(await select(`${column} NOT IN ($1,$2)`, "ACCEPTED", "RETURNED")).toEqual([]);
  });

  it.each(GIFTS)("$table decision_outcome: refuses a value outside the enum", async ({ table, row }) => {
    const [{ id }] = await insert(table, row(), "id");
    await expect(db.$executeRawUnsafe(`UPDATE ${table} SET "decision_outcome" = $1 WHERE ${table}."id" = $2`, "accepted", id)).rejects.toThrow();
  });

  it("claims a posting by upsert on its unique key, whether or not the gift has one", async () => {
    const onConflict = `ON CONFLICT ("org_id","source","gift_id") DO UPDATE SET "match_state" = EXCLUDED."match_state"`;
    await insert(POSTINGS, posting({ match_state: "POST_FAILED" }), "id", onConflict);
    await insert(POSTINGS, posting({ match_state: "POSTING" }), "id", onConflict);

    expect(await db.inKindPosting.findMany({ select: { source: true, matchState: true } })).toEqual([{ source: "receipt", matchState: "POSTING" }]);
  });

  it("owes a donor letter once per gift", async () => {
    expect(await insert(LETTERS, letter(), "id", "ON CONFLICT DO NOTHING")).toHaveLength(1);
    expect(await insert(LETTERS, letter(), "id", "ON CONFLICT DO NOTHING")).toHaveLength(0);
  });

  it("locks a posting by a source bound as plain text, in the previous release's raw query and in lockPosting", async () => {
    await insert(POSTINGS, posting(), "id");
    const source = "receipt";

    const locked = await db.$transaction(
      (tx) => tx.$queryRaw<Row[]>`SELECT id FROM in_kind_postings WHERE org_id = ${TEST_ORG_ID} AND source = ${source} AND gift_id = ${GIFT} FOR UPDATE`,
    );
    expect(locked).toHaveLength(1);

    expect(await db.$transaction((tx) => lockPosting(tx, TEST_ORG_ID, "receipt", GIFT))).toMatchObject({ source: "receipt", matchState: "POSTING" });
    expect(await db.$transaction((tx) => lockPosting(tx, TEST_ORG_ID, "manual", GIFT))).toBeNull();
  });
});
