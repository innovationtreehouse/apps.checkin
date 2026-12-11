/**
 * Creates the dev store's `dev-seed` catalog that the dev reset's link step looks up, where missing:
 * the membership product with a variant per membership year, each seeded program's products, and the
 * volunteer discount code (docs/in-design/DEV_RESET.md, "Shopify dev store"). Never changes or deletes
 * anything, so it is safe to run again; run it whenever the reset reports a product, variant or code
 * it cannot find.
 *
 *   npm run dev-store-setup        (from checkin-app/)
 *
 * Needs SHOPIFY_STORE_DOMAIN, SHOPIFY_LIVE_ALLOWED_DOMAIN, SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET.
 * Refuses anything but the allowed dev store, through the live-test guard.
 */
import { assertLiveTestStore } from "../shopify-live/guard";
import { getAccessToken } from "../src/lib/shopify/client";
import { devStoreAdmin, ensureDevStoreCatalog } from "../src/lib/dev/devStoreSetup";
import { DEV_SEED_YEAR_BOUNDARY } from "../src/lib/dev/linkNames";
import { variantSlotYears } from "../src/lib/programYear";

async function main(): Promise<void> {
    const domain = assertLiveTestStore(process.env);
    const token = await getAccessToken();
    if (!token) throw new Error("dev-store-setup: the Shopify token exchange failed");
    const report = await ensureDevStoreCatalog(devStoreAdmin(domain, token), variantSlotYears(DEV_SEED_YEAR_BOUNDARY, new Date()));
    for (const what of report.created) console.log(`CREATED  ${what}`);
    console.log(`${report.present.length} already present`);
}

main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
});
