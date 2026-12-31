/**
 * During a rolling deploy the previous release keeps writing the six expense status columns and the
 * provisional resolution kind after they become enums. These run the SQL that release's Prisma client
 * emits, with plain string args and no casts, through the same driver adapter against the migrated
 * columns.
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

describeDb("provisional_resolutions.kind read and written by the previous release's client", () => {
  const T = q("provisional_resolutions");
  const PROVISIONAL = "2000000000015";
  const REAL = "0000000000031";
  const COLUMNS = ["id", "org_id", "provisional_gtin13", "kind", "real_gtin13", "rejection_reason", "recorded_at", "source_event_id"]
    .map((c) => `${T}."${c}"`).join(", ");
  type Row = { id: number; kind: unknown; real_gtin13: string | null; rejection_reason: string | null };

  /** The previous release's upsert: every decision, first or repeated, goes through it. */
  const upsert = (kind: string, realGtin13: string | null, rejectionReason: string | null) => {
    const values = [kind, realGtin13, rejectionReason, null, new Date()];
    return db.$queryRawUnsafe<Row[]>(
      `INSERT INTO ${T} ("org_id","provisional_gtin13","kind","real_gtin13","rejection_reason","source_event_id","recorded_at") VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ("org_id","provisional_gtin13") DO UPDATE SET "kind" = $8, "real_gtin13" = $9, "rejection_reason" = $10, "source_event_id" = $11, "recorded_at" = $12 WHERE (${T}."org_id" = $13 AND ${T}."provisional_gtin13" = $14 AND 1=1) RETURNING ${COLUMNS}`,
      ORG, PROVISIONAL, ...values, ...values, ORG, PROVISIONAL,
    );
  };
  /** The update a lost create race falls back to. */
  const update = (kind: string, realGtin13: string | null) =>
    db.$queryRawUnsafe<Row[]>(
      `UPDATE ${T} SET "kind" = $1, "real_gtin13" = $2, "rejection_reason" = $3, "source_event_id" = $4, "recorded_at" = $5 WHERE (${T}."org_id" = $6 AND ${T}."provisional_gtin13" = $7 AND 1=1) RETURNING ${COLUMNS}`,
      kind, realGtin13, null, null, new Date(), ORG, PROVISIONAL,
    );
  const stored = () => db.expenseProvisionalResolution.findFirstOrThrow({ where: { orgId: ORG, provisionalGtin13: PROVISIONAL } });

  it.each([
    { kind: "approved", realGtin13: REAL, rejectionReason: null },
    { kind: "mapped_to_existing", realGtin13: REAL, rejectionReason: null },
    { kind: "rejected", realGtin13: null, rejectionReason: "duplicate" },
  ])("inserts $kind with plain string args and reads it back as a string", async ({ kind, realGtin13, rejectionReason }) => {
    expect(await upsert(kind, realGtin13, rejectionReason)).toMatchObject([{ kind, real_gtin13: realGtin13, rejection_reason: rejectionReason }]);

    const found = await db.$queryRawUnsafe<Row[]>(
      `SELECT ${COLUMNS} FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."provisional_gtin13" = $2) LIMIT $3 OFFSET $4`,
      ORG, PROVISIONAL, 1, 0,
    );
    expect(found).toMatchObject([{ kind, real_gtin13: realGtin13, rejection_reason: rejectionReason }]);
    expect(await stored()).toMatchObject({ kind, realGtin13, rejectionReason });
  });

  it("changes a stored kind, by the upsert and by the plain update", async () => {
    const [{ id }] = await upsert("rejected", null, "duplicate");
    expect(await upsert("approved", REAL, null)).toMatchObject([{ id, kind: "approved" }]);

    expect(await update("mapped_to_existing", REAL)).toMatchObject([{ id, kind: "mapped_to_existing" }]);
    expect(await stored()).toMatchObject({ id, kind: "mapped_to_existing", realGtin13: REAL, rejectionReason: null });
  });

  it("refuses a kind outside the enum, on insert and on update", async () => {
    await expect(upsert("ignored", null, null)).rejects.toThrow();
    expect(await db.expenseProvisionalResolution.count()).toBe(0);

    await upsert("rejected", null, "duplicate");
    await expect(update("ignored", null)).rejects.toThrow();
    expect(await stored()).toMatchObject({ kind: "rejected" });
  });
});
