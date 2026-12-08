import type { FixtureClient } from "@/lib/dev/fixtureClient";
import { seedCatalog } from "@checkin/global-catalog";
import { seedLocalInventory } from "@checkin/local-inventory";
import { seedIncomeDev } from "@checkin/income";
import { seedBulkDonation } from "@checkin/bulk-donation";
import { getOrg } from "@/lib/components/host";
import { listQuickBooksAccounts } from "@/lib/finance/booksMap";

// The library seeds, in dependency order, with the checkin ids and QuickBooks accounts each takes.
// The caller gates the environment and binds the library runtimes.

const LIBRARIES = ["catalog", "local_inventory", "income", "bulk_donation"];

export interface SeedLibrariesOptions {
    /** A WAITING payout makes deposit exclusions read QuickBooks, so only a caller with QuickBooks asks for it. */
    includeWaiting?: boolean;
}

/** Seeds every library, or none and returns the unconfigured ones when a database URL is missing. Idempotent. */
export async function seedLibraries(prisma: FixtureClient, { includeWaiting = false }: SeedLibrariesOptions = {}): Promise<string[]> {
    const missing = LIBRARIES.filter((name) => !process.env[`${name.toUpperCase()}_DATABASE_URL`]);
    if (missing.length) return missing;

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

    const accounts = await listQuickBooksAccounts();
    const account = (name: string) => accounts.find((a) => a.name === name)!.id;
    const finance = await prisma.person.findUniqueOrThrow({ where: { email: "finance@example.com" }, select: { id: true, name: true } });
    // The bucket the donor comment names; the reset's scenario also makes it, the CLI seed does not.
    const frc = (await prisma.budgetOwner.findFirst({ where: { name: "FRC Team" } }))
        ?? (await prisma.budgetOwner.create({ data: { name: "FRC Team", isOrgLevel: false } }));
    await seedBulkDonation(orgId, {
        accounts: {
            individual: account("Contributed income:Grants from other nonprofits:Individual Donation (Indirect)"),
            matching: account("Contributed income:Corporate & foundation grants:Matching Funds"),
            volunteering: account("Contributed income:Corporate & foundation grants:Volunteering Match"),
        },
        commentBucketId: frc.id,
        goods: [
            { gtin13: gtin("Safety glasses"), quantity: 10, description: "Safety glasses, boxed", suggestedValueCents: 6500 },
            { gtin13: gtin("Sandpaper assortment"), quantity: 5, description: "Sandpaper assortment packs", suggestedValueCents: 4000 },
        ],
        actor: finance,
    });
    return [];
}
