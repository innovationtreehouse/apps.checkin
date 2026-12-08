import { getPrisma, initDb } from "./db";
import { createCatalogRepository } from "./repositories/catalog";
import { createItemReferenceRepository } from "./repositories/itemReference";
import { createItem } from "./services/itemService";
import type { UsageBehavior } from "./db/schema";

// The catalog the dev seed's receipts match against: three categories, and items whose
// manufacturer and part number let a receipt line be recognized. The caller gates the environment.

interface SeedItem { name: string; usage: UsageBehavior; manufacturer: string; partNumber: string; conversionFactor?: number }

const CATALOG: { name: string; letter: string; subcategory: [string, number]; items: SeedItem[] }[] = [
    {
        name: "Electronics", letter: "N", subcategory: ["Control System", 10],
        items: [
            { name: "Roborio v2", usage: "Durable", manufacturer: "AndyMark", partNumber: "am-3455" },
            { name: "Power Distribution Hub", usage: "Durable", manufacturer: "Seed Robotics", partNumber: "SR-PDH" },
            { name: "Servo motor, standard", usage: "Durable", manufacturer: "Seed Robotics", partNumber: "SR-SV200" },
            { name: "Jumper wire kit", usage: "Short Life Consumable", manufacturer: "Seed Electronics", partNumber: "SE-JW120" },
        ],
    },
    {
        name: "Fasteners", letter: "F", subcategory: ["Bolts and screws", 10],
        items: [
            { name: "Hex bolt 1/4-20 x 1in", usage: "Single Use", manufacturer: "Seed Hardware", partNumber: "SH-HB1420", conversionFactor: 50 },
            { name: "Wood screw #8 x 1-1/4in", usage: "Single Use", manufacturer: "Seed Hardware", partNumber: "SH-WS8125", conversionFactor: 100 },
        ],
    },
    {
        name: "Wood and shop stock", letter: "W", subcategory: ["Sheet goods and supplies", 10],
        items: [
            { name: "Birch plywood 1/2in sheet", usage: "Long Life Consumable", manufacturer: "Seed Lumber", partNumber: "SL-PLY12" },
            { name: "Wood glue 16oz", usage: "Short Life Consumable", manufacturer: "Seed Hardware", partNumber: "SH-WG16" },
            { name: "Sandpaper assortment", usage: "Short Life Consumable", manufacturer: "Seed Hardware", partNumber: "SH-SPA" },
            { name: "Safety glasses", usage: "Durable", manufacturer: "Seed Safety", partNumber: "SS-GL1" },
        ],
    },
];

/** Seeds the catalog; idempotent by category letter, item name and part number. Returns each item's GTIN by name. */
export async function seedCatalog(): Promise<Map<string, string>> {
    const db = getPrisma();
    const repo = createCatalogRepository(db);
    const refRepo = createItemReferenceRepository(db);
    await initDb();

    const gtins = new Map<string, string>();
    for (const c of CATALOG) {
        const category = (await db.category.findFirst({ where: { letter: c.letter } })) ?? (await repo.createCategory({ name: c.name, letter: c.letter }));
        const [subName, subNumber] = c.subcategory;
        const subcategory = (await db.subcategory.findFirst({ where: { categoryId: category.id, number: subNumber } }))
            ?? (await repo.createSubcategory({ name: subName, number: subNumber, categoryId: category.id }));
        for (const item of c.items) {
            const gtin13 = (await db.item.findFirst({ where: { name: item.name, archivedAt: null } }))?.gtin13
                ?? (await createItem({ name: item.name, categoryId: category.id, subcategoryId: subcategory.id, usageBehavior: item.usage, createdByUserId: 0, createdByUsername: "seed" })).gtin13;
            gtins.set(item.name, gtin13);
            if (!(await db.itemReference.findFirst({ where: { gtin13, partNumber: item.partNumber } }))) {
                await refRepo.createItemReference({
                    gtin13, partNumber: item.partNumber, manufacturer: item.manufacturer, conversionFactor: item.conversionFactor ?? 1,
                    createdByUserId: 0, createdByUsername: "seed",
                });
            }
        }
    }
    return gtins;
}
