/**
 * Clears the dev store for the full reset (db-rebuild-dev.yml): every order, every customer and the
 * member discount codes the app minted. Keeps the dev-seed catalog, the volunteer code and citest
 * objects, and lists any other product without deleting it.
 *
 *   npx tsx scripts/dev-store-wipe.ts      (from checkin-app/)
 *
 * Needs SHOPIFY_STORE_DOMAIN, SHOPIFY_LIVE_ALLOWED_DOMAIN, SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET.
 * Refuses anything but the allowed dev store, through the live-test guard.
 */
import { assertLiveTestStore } from "../shopify-live/guard";
import { config } from "../src/lib/config";
import { getAccessToken } from "../src/lib/shopify/client";
import { devStoreWipeAdmin, wipeDevStore } from "../src/lib/dev/devStoreWipe";

async function main(): Promise<void> {
    if (config.checkinEnv() !== "dev") throw new Error(`refusing: CHECKIN_ENV is ${config.checkinEnv()}, not dev`);
    const domain = assertLiveTestStore(process.env);
    const token = await getAccessToken();
    if (!token) throw new Error("dev-store-wipe: the Shopify token exchange failed");
    const report = await wipeDevStore(devStoreWipeAdmin(domain, token));
    console.log(`deleted ${report.orders} orders, ${report.customers} customers, ${report.discounts} minted discount codes`);
    for (const title of report.unknownProducts) console.log(`KEPT, neither dev-seed nor citest: product "${title}"`);
}

main().catch((e) => {
    console.error(`dev-store-wipe failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
});
