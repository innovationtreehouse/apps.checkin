/**
 * During a rolling deploy the previous release keeps writing the proposal, challenge and provisional
 * tables after their status columns become enums. These run the SQL that release's Prisma client
 * emits, with plain string args and no casts, through the same driver adapter against the migrated columns.
 */
import { it, expect, beforeEach } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";

const GTIN = "0011111111116";
const ORG = "org-1";

async function seedReference(): Promise<number> {
  const category = await prisma.category.create({ data: { name: "Cat", letter: "N" } });
  const subcategory = await prisma.subcategory.create({ data: { name: "Sub", number: 1, categoryId: category.id } });
  await prisma.item.create({ data: { gtin13: GTIN, name: "Item", categoryId: category.id, subcategoryId: subcategory.id, sequence: 1, usageBehavior: "Durable" } });
  return (await prisma.itemReference.create({ data: { gtin13: GTIN, partNumber: "P-1" } })).id;
}

type Table = {
  name: string;
  from: string;
  to: string;
  insert: (status: string, n: number) => Promise<{ status: unknown }[]>;
  readBack: () => Promise<{ status: string }>;
};

const TABLES: Table[] = [
  {
    name: "item_reference_proposals",
    from: "pending",
    to: "superseded",
    insert: (status) =>
      prisma.$queryRawUnsafe(
        `INSERT INTO "public"."item_reference_proposals" ("gtin13","org_id","org_name","local_user_id","proposed_at","status","conversion_factor") VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING "public"."item_reference_proposals"."status"`,
        GTIN, ORG, "Org", 1, new Date(), status, 1,
      ),
    readBack: () => prisma.itemReferenceProposal.findFirstOrThrow(),
  },
  {
    name: "conversion_challenges",
    from: "pending",
    to: "accepted",
    insert: async (status) =>
      prisma.$queryRawUnsafe(
        `INSERT INTO "public"."conversion_challenges" ("item_reference_id","local_user_id","org_id","org_name","current_factor","proposed_factor","reason","status","created_at") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING "public"."conversion_challenges"."status"`,
        (await prisma.itemReference.findFirstOrThrow()).id, 1, ORG, "Org", 1, 2, "Box of two", status, new Date(),
      ),
    readBack: () => prisma.conversionChallenge.findFirstOrThrow(),
  },
  {
    name: "provisional_items",
    from: "pending",
    to: "mapped_to_existing",
    insert: (status, n) =>
      prisma.$queryRawUnsafe(
        `INSERT INTO "public"."provisional_items" ("provisional_gtin13","org_id","org_name","local_user_id","proposed_name","proposed_usage_behavior","proposed_at","status","conversion_factor") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING "public"."provisional_items"."status"`,
        `020000000001${n}`, ORG, "Org", 1, "Thing", "Durable", new Date(), status, 1,
      ),
    readBack: () => prisma.provisionalItem.findFirstOrThrow(),
  },
];

beforeEach(async () => {
  await resetDb();
  if (process.env.CATALOG_DATABASE_URL) await seedReference();
});

for (const t of TABLES) {
  const T = `"public"."${t.name}"`;

  describeDb(`${t.name}.status written by the previous release's client`, () => {
    it("inserts, filters, updates and groups with plain string args, and reads the status back as a string", async () => {
      expect((await t.insert(t.from, 1))[0].status).toBe(t.from);

      const found = await prisma.$queryRawUnsafe<{ id: number }[]>(
        `SELECT ${T}."id", ${T}."status" FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."status" IN ($2,$3)) OFFSET $4`,
        ORG, t.from, "rejected", 0,
      );
      expect(found).toHaveLength(1);

      const updated = await prisma.$executeRawUnsafe(
        `UPDATE ${T} SET "status" = $1 WHERE (${T}."org_id" = $2 AND ${T}."status" = $3)`,
        t.to, ORG, t.from,
      );
      expect(updated).toBe(1);

      const grouped = await prisma.$queryRawUnsafe<{ status: unknown }[]>(
        `SELECT COUNT(*) AS "_count$_all", ${T}."status" FROM ${T} WHERE ${T}."status" NOT IN ($1,$2) GROUP BY ${T}."status" OFFSET $3`,
        t.from, "rejected", 0,
      );
      expect(grouped.map((r) => r.status)).toEqual([t.to]);

      expect((await t.readBack()).status).toBe(t.to);
    });

    it("refuses a value outside the enum", async () => {
      await expect(t.insert("PENDING", 2)).rejects.toThrow();
    });
  });
}
