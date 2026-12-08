/**
 * Catalog dev/test seed CLI: writes the dev seed's catalog (src/seed.ts) against
 * CATALOG_DATABASE_URL. Only the local/flow env seeds from here; other callers of
 * seedCatalog gate their own environment.
 */
import * as dotenv from "dotenv";
import { getPrisma } from "../src/db";
import { seedCatalog } from "../src/seed";

dotenv.config();

async function main(): Promise<void> {
  // Fixture rows must never reach a live catalog.
  if (process.env.CHECKIN_ENV !== "local") {
    throw new Error(`Refusing to seed the catalog: CHECKIN_ENV is "${process.env.CHECKIN_ENV ?? ""}", not "local".`);
  }
  if (!process.env.CATALOG_DATABASE_URL) {
    throw new Error("CATALOG_DATABASE_URL is not set — the catalog seed needs a database.");
  }
  const gtins = await seedCatalog();
  console.log(`🌱 Catalog seed complete: ${gtins.size} items.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await getPrisma().$disconnect();
  });
