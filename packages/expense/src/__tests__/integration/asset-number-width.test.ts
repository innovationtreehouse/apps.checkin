/** The migration that pads asset numbers to three digits, and the trigger that keeps them so while the previous release still writes two. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it, expect } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { ORG } from "../helpers/seed";

const SQL = readFileSync(join(__dirname, "../../../prisma/migrations/20261221180000_asset_numbers_three_digits/migration.sql"), "utf8");
const BACKFILL = SQL.slice(SQL.indexOf('UPDATE "capital_assets"'), SQL.lastIndexOf("COMMIT;"));

const row = (assetNumber: string, parentAssetNumber: string | null = null, orgId = ORG) => ({ orgId, assetNumber, parentAssetNumber, description: "Lathe", seeded: true });
const numbers = async () => (await db.capitalAsset.findMany({ orderBy: { id: "asc" } })).map((a) => [a.orgId, a.assetNumber, a.parentAssetNumber]);

/** Writes rows as they stood before the trigger existed, then runs the migration's backfill. */
async function backfill(rows: ReturnType<typeof row>[]) {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "capital_assets" DISABLE TRIGGER "capital_assets_pad_asset_numbers"`);
    await tx.capitalAsset.createMany({ data: rows });
    await tx.$executeRawUnsafe(`ALTER TABLE "capital_assets" ENABLE TRIGGER "capital_assets_pad_asset_numbers"`);
    await tx.$executeRawUnsafe(BACKFILL);
  });
}

describeDb("asset number width", () => {
  it("the backfill pads short numbers in every org and leaves the rest as they are", async () => {
    await backfill([row("ITFA02"), row("ITFA7", "ITFA02"), row("ITFA003", "ITFA04"), row("ITFA100", "ITFA1000"), row("ITFA1000"), row("ITFA02", null, "other-org")]);
    expect(await numbers()).toEqual([
      [ORG, "ITFA002", null], [ORG, "ITFA007", "ITFA002"], [ORG, "ITFA003", "ITFA004"],
      [ORG, "ITFA100", "ITFA1000"], [ORG, "ITFA1000", null], ["other-org", "ITFA002", null],
    ]);
  });

  it("the backfill fails, changing nothing, when two rows of one org would share a number", async () => {
    await expect(backfill([row("ITFA02"), row("ITFA002")])).rejects.toThrow();
    expect(await numbers()).toEqual([]);
  });

  it("the previous release's two-digit mint is stored with three, and its seed of a held number is refused", async () => {
    await db.capitalAsset.create({ data: row("ITFA23", "ITFA02") });
    expect(await numbers()).toEqual([[ORG, "ITFA023", "ITFA002"]]);
    await expect(db.capitalAsset.create({ data: row("ITFA23") })).rejects.toMatchObject({ code: "P2002" });
    expect(await db.capitalAsset.count()).toBe(1);
  });
});
