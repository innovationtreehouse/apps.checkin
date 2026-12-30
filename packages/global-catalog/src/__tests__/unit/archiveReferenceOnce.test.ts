/** Archiving a reference happens once, and never on an archived item. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { describeDb, racing, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import { configureCatalog } from "../../runtime";
import { archive } from "../../routes/itemReferences";

const GTIN = "0011111111116";
const FIRST = { archivedAt: new Date("2026-01-01"), updatedByUserId: 1, updatedByUsername: "Fran First" };

describeDb("archiving a reference", () => {
  let id: number;
  const archiveIt = () => archive({ req: new Request("http://test", { method: "POST" }), params: { id: String(id) } });
  const stored = () => prisma.itemReference.findUniqueOrThrow({ where: { id } });

  beforeEach(async () => {
    await resetDb();
    configureCatalog({
      auth: { getPrincipal: async () => ({ id: 2, name: "Sam Second" }) },
      org: async () => ({ id: "org-1", name: "Org One" }),
    });
    const { id: categoryId } = await prisma.category.create({ data: { name: "Tools", letter: "T" } });
    const { id: subcategoryId } = await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId } });
    await prisma.item.create({ data: { gtin13: GTIN, name: "Drill", categoryId, subcategoryId, sequence: 1, usageBehavior: "Durable" } });
    id = (await prisma.itemReference.create({ data: { gtin13: GTIN, partNumber: "P-1", manufacturer: "Acme" } })).id;
  });

  it("records when, and by whom", async () => {
    await archiveIt();
    expect(await stored()).toMatchObject({ archivedAt: expect.any(Date), updatedByUserId: 2, updatedByUsername: "Sam Second" });
  });

  it("is refused the second time, keeping the first date and person", async () => {
    await prisma.itemReference.update({ where: { id }, data: FIRST });
    await expect(archiveIt()).rejects.toMatchObject({ status: 409, message: "Reference is already archived" });
    expect(await stored()).toMatchObject(FIRST);
  });

  it("is refused when someone else archives it at the same moment", async () => {
    const result = await racing((tx) => tx.itemReference.update({ where: { id }, data: FIRST }), archiveIt);
    expect(result).toMatchObject({ status: "rejected", reason: { status: 409, message: "Reference is already archived" } });
    expect(await stored()).toMatchObject(FIRST);
  });

  it("is refused while its item is archived", async () => {
    await prisma.item.update({ where: { gtin13: GTIN }, data: { archivedAt: new Date() } });
    await expect(archiveIt()).rejects.toMatchObject({ status: 409, message: "This item is archived, so its references can't be changed" });
    expect((await stored()).archivedAt).toBeNull();
  });
});
