import { beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import { get } from "../../routes/audit";

const BY = { createdByUserId: 1, createdByUsername: "Casey Creator", updatedByUserId: 2, updatedByUsername: "Eli Editor" };

beforeEach(resetDb);

describeDb("GET /api/catalog/audit", () => {
  it("lists every item and reference, archived ones too, oldest change first, with who made and last changed each", async () => {
    const category = await prisma.category.create({ data: { name: "Tools", letter: "T" } });
    const sub = await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId: category.id } });
    const item = (gtin13: string, sequence: number, updatedAt: Date, archivedAt: Date | null) =>
      prisma.item.create({
        data: { gtin13, name: `Item ${sequence}`, categoryId: category.id, subcategoryId: sub.id, sequence, usageBehavior: "Durable", updatedAt, archivedAt, ...BY },
      });
    await item("0011111111116", 1, new Date("2026-02-01"), null);
    await item("0022222222223", 2, new Date("2026-01-01"), new Date("2026-01-01"));
    const reference = (partNumber: string, updatedAt: Date, archivedAt: Date | null) =>
      prisma.itemReference.create({ data: { gtin13: "0011111111116", partNumber, updatedAt, archivedAt, ...BY } });
    await reference("newer", new Date("2026-02-01"), null);
    await reference("older", new Date("2026-01-01"), new Date("2026-01-01"));

    const { Item, ItemReference } = await get({ req: new Request("http://test/api/catalog/audit"), params: {} });

    expect(Item).toMatchObject([
      { name: "Item 2", archivedAt: expect.any(Date), category: { name: "Tools" }, subcategory: { name: "Hand" }, ...BY },
      { name: "Item 1", archivedAt: null, ...BY },
    ]);
    expect(ItemReference).toMatchObject([
      { partNumber: "older", archivedAt: expect.any(Date), ...BY },
      { partNumber: "newer", archivedAt: null, ...BY },
    ]);
  });
});
