/** An archived category or subcategory takes no new items, and the items it has stay editable. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { describeDb, racing, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import type { Prisma } from "../../generated/prisma/client";
import { configureCatalog } from "../../runtime";
import type { CatalogRouteCtx } from "../../contract";
import { create, update } from "../../routes/items";
import { approve } from "../../routes/provisionalItems";

const write = (body: object, params: Record<string, string> = {}): CatalogRouteCtx => ({
  req: new Request("http://test/api/catalog", { method: "POST", body: JSON.stringify(body) }),
  params,
});

for (const level of ["category", "subcategory"] as const) describeDb(`an archived ${level}`, () => {
  let categoryId: number;
  let subcategoryId: number;
  const refused = { status: 409, message: `This ${level} is archived, so new items can't be added to it` };
  const widget = () => ({ name: "Widget", categoryId, subcategoryId, usageBehavior: "Durable" });
  const archiveIn = (tx: Prisma.TransactionClient) =>
    level === "category"
      ? tx.category.update({ where: { id: categoryId }, data: { archivedAt: new Date() } })
      : tx.subcategory.update({ where: { id: subcategoryId }, data: { archivedAt: new Date() } });
  const propose = () =>
    prisma.provisionalItem.create({
      data: {
        orgId: "org-2", orgName: "Org Two", localUserId: 3, provisionalGtin13: "0200000100005", proposedName: "Widget",
        proposedUsageBehavior: "Durable", proposedCategoryId: categoryId, proposedSubcategoryId: subcategoryId,
      },
    });

  beforeEach(async () => {
    await resetDb();
    configureCatalog({
      auth: { getPrincipal: async () => ({ id: 7, name: "Morgan Manager" }) },
      org: async () => ({ id: "org-1", name: "Org One" }),
    });
    categoryId = (await prisma.category.create({ data: { name: "Tools", letter: "T" } })).id;
    subcategoryId = (await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId } })).id;
  });

  it("refuses a new item", async () => {
    await archiveIn(prisma);
    await expect(create(write(widget()))).rejects.toMatchObject(refused);
    expect(await prisma.item.count()).toBe(0);
  });

  it("refuses a new item when the archive commits while it is being created", async () => {
    const result = await racing(archiveIn, () => create(write(widget())));
    expect(result).toMatchObject({ status: "rejected", reason: refused });
    expect(await prisma.item.count()).toBe(0);
  });

  it("refuses approving a provisional item into it, and leaves the proposal pending", async () => {
    const { id } = await propose();
    await archiveIn(prisma);
    await expect(approve(write({}, { id: String(id) }))).rejects.toMatchObject(refused);
    expect(await prisma.provisionalItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "pending", resultGtin13: null });
    expect(await prisma.item.count()).toBe(0);
    expect(await prisma.orgEvent.count()).toBe(0);
  });

  it("lets the reviewer approve the provisional item into an active one instead", async () => {
    const { id } = await propose();
    await archiveIn(prisma);
    const other = await prisma.category.create({ data: { name: "Hardware", letter: "H" } });
    const otherSub = await prisma.subcategory.create({ data: { name: "Bolts", number: 2, categoryId: other.id } });
    await approve(write({ categoryId: other.id, subcategoryId: otherSub.id }, { id: String(id) }));
    expect(await prisma.item.findMany()).toMatchObject([{ name: "Widget", categoryId: other.id, subcategoryId: otherSub.id }]);
  });

  it("keeps the items it already has editable", async () => {
    await create(write(widget()));
    await archiveIn(prisma);
    const { gtin13 } = await prisma.item.findFirstOrThrow();
    await update(write({ name: "Better widget", usageBehavior: "Single Use" }, { gtin13 }));
    expect(await prisma.item.findMany()).toMatchObject([{ gtin13, name: "Better widget", usageBehavior: "Single Use", categoryId, subcategoryId }]);
  });
});
