import { getPrisma } from "./lib/db";

// Stock the org already holds before any seeded receipt arrives: each item on its shelf with a
// count. The host passes the catalog's GTINs; the caller gates the environment. Idempotent.

export interface SeedStock { gtin13: string; quantity: number; desired: number; location: string }

export async function seedLocalInventory(orgId: string, stock: SeedStock[]): Promise<void> {
    const db = getPrisma();
    const locationIds = new Map<string, number>();
    for (const s of stock) {
        let locationId = locationIds.get(s.location);
        if (locationId === undefined) {
            const found = (await db.location.findFirst({ where: { orgId, name: s.location } })) ?? (await db.location.create({ data: { orgId, name: s.location } }));
            locationId = found.id;
            locationIds.set(s.location, locationId);
        }
        await db.orgItem.upsert({
            where: { orgGtin: { orgId, gtin13: s.gtin13 } },
            create: { orgId, gtin13: s.gtin13, existingQuantity: s.quantity, desiredQuantity: s.desired, locationId },
            update: {},
        });
    }
}
