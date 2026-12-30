/**
 * During a rolling deploy the previous release keeps writing the six expense status columns after
 * they become enums. These run the SQL that release's Prisma client emits, with plain string args
 * and no casts, through the same driver adapter against the migrated columns.
 */
import { it, expect } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { ORG, seedExpense, seedLineItem } from "../helpers/seed";

type Column = {
  table: string;
  /** Inserts one row whose status is the given string, or the column default when it is null; returns the stored status. */
  insert: (status: string | null, n: number) => Promise<{ status: unknown }>;
  values: [first: string, second: string];
  defaultValue: string | null;
  stray: string;
  read: () => Promise<{ status: string }>;
};

const q = (table: string) => `"public"."${table}"`;

async function insertRow(table: string, cols: Record<string, unknown>, status: string | null): Promise<{ status: unknown }> {
  const all = status === null ? cols : { ...cols, status };
  const names = Object.keys(all).map((c) => `"${c}"`).join(",");
  const params = Object.keys(all).map((_, i) => `$${i + 1}`).join(",");
  const [row] = await db.$queryRawUnsafe<{ status: unknown }[]>(
    `INSERT INTO ${q(table)} (${names}) VALUES (${params}) RETURNING ${q(table)}."id", ${q(table)}."status"`,
    ...Object.values(all),
  );
  return row;
}

async function line(): Promise<{ expenseId: string; lineItemId: number }> {
  const expenseId = await seedExpense();
  return { expenseId, lineItemId: await seedLineItem(expenseId) };
}

const COLUMNS: Column[] = [
  {
    table: "line_item_owner_approvals",
    insert: async (status) => {
      const { expenseId, lineItemId } = await line();
      return insertRow("line_item_owner_approvals", { expense_id: expenseId, line_item_id: lineItemId }, status);
    },
    values: ["pending", "approved"],
    defaultValue: "pending",
    stray: "PENDING",
    read: () => db.lineItemOwnerApproval.findFirstOrThrow({ orderBy: { id: "asc" } }),
  },
  {
    table: "expense_holds",
    insert: async (status) => {
      const { expenseId, lineItemId } = await line();
      return insertRow("expense_holds", { org_id: ORG, expense_id: expenseId, line_item_id: lineItemId, reason: "NO_MATCH", matched_rows: "[]" }, status);
    },
    values: ["PENDING", "RESOLVED"],
    defaultValue: "PENDING",
    stray: "pending",
    read: () => db.expenseHold.findFirstOrThrow({ orderBy: { id: "asc" } }),
  },
  {
    table: "provisional_item_maps",
    insert: (status, n) => insertRow("provisional_item_maps", { provisional_gtin13: `200000000000${n}`, org_id: ORG }, status),
    values: ["pending", "mapped_to_existing"],
    defaultValue: "pending",
    stray: "superseded",
    read: () => db.provisionalItemMap.findFirstOrThrow({ orderBy: { id: "asc" } }),
  },
  {
    table: "received_expense_payloads",
    insert: (status, n) => insertRow("received_expense_payloads", { org_id: ORG, receipt_id: `old-client-${n}`, payload_json: "{}" }, status),
    values: ["received", "failed"],
    defaultValue: null,
    stray: "refused",
    read: () => db.receivedExpensePayload.findFirstOrThrow({ orderBy: { id: "asc" } }),
  },
  {
    table: "received_org_events",
    insert: (status, n) => insertRow("received_org_events", { id: 900 + n, org_id: ORG, event_type: "item_reviewed", payload: "{}", received_at: new Date() }, status),
    values: ["pending", "processed"],
    defaultValue: "pending",
    stray: "done",
    read: () => db.expenseReceivedOrgEvent.findFirstOrThrow({ orderBy: { id: "asc" } }),
  },
  {
    table: "capital_assets",
    insert: (status, n) => insertRow("capital_assets", { org_id: ORG, asset_number: `ITFA9${n}`, description: "Lathe" }, status),
    values: ["tracked", "tracked"],
    defaultValue: "tracked",
    stray: "retired",
    read: () => db.capitalAsset.findFirstOrThrow({ orderBy: { id: "asc" } }),
  },
];

describeDb("expense status columns written by the previous release's client", () => {
  it.each(COLUMNS)("$table: inserts, filters, updates and groups with plain string args, and reads the status back as a string", async (c) => {
    const T = q(c.table);
    const [first, second] = c.values;
    expect((await c.insert(first, 1)).status).toBe(first);

    const found = await db.$queryRawUnsafe<{ id: unknown }[]>(`SELECT ${T}."id", ${T}."status" FROM ${T} WHERE ${T}."status" IN ($1,$2) OFFSET $3`, first, second, 0);
    expect(found).toHaveLength(1);

    const updated = await db.$executeRawUnsafe(`UPDATE ${T} SET "status" = $1 WHERE ${T}."status" = $2`, second, first);
    expect(updated).toBe(1);

    const grouped = await db.$queryRawUnsafe<{ status: unknown }[]>(
      `SELECT COUNT(*) AS "_count$_all", ${T}."status" FROM ${T} WHERE ${T}."status" NOT IN ($1) GROUP BY ${T}."status" OFFSET $2`,
      first, 0,
    );
    expect(grouped.map((r) => r.status)).toEqual(first === second ? [] : [second]);

    expect((await c.read()).status).toBe(second);
  });

  it.each(COLUMNS.filter((c) => c.defaultValue !== null))("$table: a row written without a status takes the enum default", async (c) => {
    expect((await c.insert(null, 2)).status).toBe(c.defaultValue);
  });

  it.each(COLUMNS)("$table: refuses a value outside the enum", async (c) => {
    await expect(c.insert(c.stray, 3)).rejects.toThrow();
  });
});
