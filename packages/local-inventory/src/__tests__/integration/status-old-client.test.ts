/**
 * During a rolling deploy the previous release keeps writing the provisional, merge-conflict,
 * org-event and delta tables after their status columns become enums. These run the SQL that
 * release's Prisma client emits, with plain string args and no casts, through the same driver
 * adapter against the migrated columns.
 */
import { it, expect } from "vitest";
import { describeDb } from "../helpers/db";
import { setupIntegrationDb } from "../helpers/setup";
import { TEST_ORG_ID } from "../helpers/seed";
import { db } from "../../lib/db/index";

type Table = {
  name: string;
  from: string;
  to: string;
  /** The column's default, or null when it has none. */
  default: string | null;
  row: (n: number) => Record<string, unknown>;
  readBack: () => Promise<{ status: string }>;
};

const TABLES: Table[] = [
  {
    name: "provisional_items",
    from: "pending",
    to: "mapped_to_existing",
    default: "pending",
    row: (n) => ({ provisional_gtin13: `200000000000${n}`, name: "Widget", usage_behavior: "Unknown", org_id: TEST_ORG_ID, proposed_at: new Date(), conversion_factor: 1 }),
    readBack: () => db.inventoryProvisionalItem.findFirstOrThrow(),
  },
  {
    name: "inventory_merge_conflicts",
    from: "pending",
    to: "resolved",
    default: "pending",
    row: (n) => ({ org_id: TEST_ORG_ID, provisional_gtin13: "2000000000015", real_gtin13: "0000000000031", conflict_type: "uom_mismatch", provisional_conversion_factor: 1, existing_conversion_factor: 12, source_event_id: n }),
    readBack: () => db.inventoryMergeConflict.findFirstOrThrow(),
  },
  {
    name: "received_org_events",
    from: "pending",
    to: "processed",
    default: "pending",
    row: () => ({ org_id: TEST_ORG_ID, event_type: "provisional_approved", payload: "{}", received_at: new Date() }),
    readBack: () => db.inventoryReceivedOrgEvent.findFirstOrThrow(),
  },
  {
    name: "received_inventory_deltas",
    from: "failed",
    to: "applied",
    default: null,
    row: (n) => ({ org_id: TEST_ORG_ID, source_key: `receipt:r${n}`, receipt_id: `r${n}`, delta_json: "{}", received_at: new Date() }),
    readBack: () => db.receivedInventoryDelta.findFirstOrThrow(),
  },
];

setupIntegrationDb();

for (const t of TABLES) {
  const T = `"public"."${t.name}"`;

  /** The previous release's INSERT: the status column is left out when the write sets none. */
  function insert(status: string | undefined, n: number) {
    const row = { ...t.row(n), ...(status !== undefined && { status }) };
    const columns = Object.keys(row).map((c) => `"${c}"`).join(",");
    const params = Object.keys(row).map((_, i) => `$${i + 1}`).join(",");
    return db.$queryRawUnsafe<{ status: unknown }[]>(
      `INSERT INTO ${T} (${columns}) VALUES (${params}) RETURNING ${T}."status"`,
      ...Object.values(row),
    );
  }

  describeDb(`${t.name}.status written by the previous release's client`, () => {
    it("inserts, filters, updates and groups with plain string args, and reads the status back as a string", async () => {
      expect((await insert(t.from, 1))[0].status).toBe(t.from);

      const found = await db.$queryRawUnsafe<{ id: number }[]>(
        `SELECT ${T}."id", ${T}."status" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."status" IN ($2)) OFFSET $3`,
        TEST_ORG_ID, t.from, 0,
      );
      expect(found).toHaveLength(1);

      const updated = await db.$executeRawUnsafe(
        `UPDATE ${T} SET "status" = $1 WHERE (${T}."org_id" = $2 AND ${T}."status" = $3)`,
        t.to, TEST_ORG_ID, t.from,
      );
      expect(updated).toBe(1);

      const grouped = await db.$queryRawUnsafe<{ status: unknown }[]>(
        `SELECT COUNT(*) AS "_count$_all", ${T}."status" FROM ${T} WHERE ${T}."status" NOT IN ($1) GROUP BY ${T}."status" OFFSET $2`,
        t.from, 0,
      );
      expect(grouped.map((r) => r.status)).toEqual([t.to]);

      expect((await t.readBack()).status).toBe(t.to);
    });

    if (t.default !== null) {
      it("gives an insert with no status the column's default", async () => {
        expect((await insert(undefined, 2))[0].status).toBe(t.default);
      });
    }

    it("refuses a value outside the enum", async () => {
      await expect(insert(t.from.toUpperCase(), 3)).rejects.toThrow();
    });
  });
}
