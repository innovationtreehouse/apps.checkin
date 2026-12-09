import type { FixtureClient } from "@/lib/dev/fixtureClient";
import { seedCatalog } from "@checkin/global-catalog";
import { seedLocalInventory } from "@checkin/local-inventory";
import { seedIncomeDev } from "@checkin/income";
import { seedBulkDonation } from "@checkin/bulk-donation";
import { getOrg } from "@/lib/components/host";
import { listQuickBooksAccounts } from "@/lib/finance/booksMap";
import { refreshQuickBooksLists } from "@/lib/finance/quickBooksLists";
import { config } from "@/lib/config";

// The library seeds, in dependency order, with the checkin ids and QuickBooks accounts each takes.
// The caller gates the environment and binds the library runtimes.

const LIBRARIES = ["catalog", "local_inventory", "income", "bulk_donation"];

const DONATION_ACCOUNTS = {
    individual: "Contributed income:Grants from other nonprofits:Individual Donation (Indirect)",
    matching: "Contributed income:Corporate & foundation grants:Matching Funds",
    volunteering: "Contributed income:Corporate & foundation grants:Volunteering Match",
};

// A reset has truncated the saved QuickBooks lists, so off local they are read again first.
async function donationAccounts(): Promise<typeof DONATION_ACCOUNTS> {
    if (!config.quickBooksMockActive() && !(await refreshQuickBooksLists())) {
        throw new Error("QuickBooks is not connected on this instance, so the library seeds cannot find the donation accounts.");
    }
    const accounts = (await listQuickBooksAccounts()).filter((a) => a.active);
    const missing: string[] = [];
    const id = (name: string) => {
        const found = accounts.find((a) => a.name === name);
        if (!found) missing.push(`"${name}"`);
        return found?.id ?? "";
    };
    const ids = { individual: id(DONATION_ACCOUNTS.individual), matching: id(DONATION_ACCOUNTS.matching), volunteering: id(DONATION_ACCOUNTS.volunteering) };
    if (missing.length) throw new Error(`The library seeds could not find QuickBooks account ${missing.join(", ")}. Run the dev sandbox setup script.`);
    return ids;
}

export interface SeedLibrariesOptions {
    /** A WAITING payout makes deposit exclusions read QuickBooks, so only a caller with QuickBooks asks for it. */
    includeWaiting?: boolean;
}

/** Seeds every library, or none and returns the unconfigured ones when a database URL is missing. Idempotent. */
export async function seedLibraries(prisma: FixtureClient, { includeWaiting = false }: SeedLibrariesOptions = {}): Promise<string[]> {
    const missing = LIBRARIES.filter((name) => !process.env[`${name.toUpperCase()}_DATABASE_URL`]);
    if (missing.length) return missing;

    // Before any library is written, so a missing account leaves them all unseeded.
    const accounts = await donationAccounts();
    const { id: orgId } = await getOrg();
    const gtins = await seedCatalog();
    const gtin = (name: string) => gtins.get(name)!;
    await seedLocalInventory(orgId, [
        { gtin13: gtin("Roborio v2"), quantity: 2, desired: 3, location: "Robotics cage" },
        { gtin13: gtin("Power Distribution Hub"), quantity: 1, desired: 2, location: "Robotics cage" },
        { gtin13: gtin("Hex bolt 1/4-20 x 1in"), quantity: 120, desired: 200, location: "Fastener drawers" },
        { gtin13: gtin("Wood glue 16oz"), quantity: 3, desired: 4, location: "Woodshop shelf" },
        { gtin13: gtin("Safety glasses"), quantity: 18, desired: 20, location: "Woodshop shelf" },
    ]);
    await seedIncomeDev(orgId, { includeWaiting });

    const finance = await prisma.person.findUniqueOrThrow({ where: { email: "finance@example.com" }, select: { id: true, name: true } });
    // The bucket the donor comment names; the reset's scenario also makes it, the CLI seed does not.
    const frc = (await prisma.budgetOwner.findFirst({ where: { name: "FRC Team" } }))
        ?? (await prisma.budgetOwner.create({ data: { name: "FRC Team", isOrgLevel: false } }));
    await seedBulkDonation(orgId, {
        accounts,
        commentBucketId: frc.id,
        goods: [
            { gtin13: gtin("Safety glasses"), quantity: 10, description: "Safety glasses, boxed", suggestedValueCents: 6500 },
            { gtin13: gtin("Sandpaper assortment"), quantity: 5, description: "Sandpaper assortment packs", suggestedValueCents: 4000 },
        ],
        actor: finance,
    });
    return [];
}
