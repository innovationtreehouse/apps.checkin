import { beforeAll, beforeEach, expect, it } from "vitest";
import { describeDb, racing, resetDb } from "../helpers/db";
import { initDb, prisma } from "../../db";
import * as categories from "../../routes/categories";
import * as subcategories from "../../routes/subcategories";
import { resolveOrCreateCategory, resolveOrCreateSubcategory } from "../../services/categoryService";
import { allocateAndInsertItem, createItem, resolveItemContext } from "../../services/itemService";
import { allocateNextProvisionalGtin, approveProvisionalProposal, createProvisionalItem } from "../../services/provisionalGtinService";
import { buildGtin13 } from "../../lib/gtin";
import type { CatalogRouteCtx } from "../../contract";
import type { Prisma } from "../../generated/prisma/client";

const call = (method: string, body: object, id?: number): CatalogRouteCtx => ({
  req: new Request("http://test/catalog", { method, body: JSON.stringify(body) }),
  params: id === undefined ? {} : { id: String(id) },
});

const conflict = { status: "rejected", reason: { status: 409 } };

beforeAll(initDb);
beforeEach(resetDb);

describeDb("a category letter belongs to one category", () => {
  it("a create racing a create with the same letter gets a 409", async () => {
    const result = await racing(
      (tx) => tx.category.create({ data: { name: "First", letter: "K" } }),
      () => categories.create(call("POST", { name: "Second", letter: "K" })),
    );
    expect(result).toMatchObject(conflict);
    expect(await prisma.category.findMany({ where: { letter: "K" } })).toMatchObject([{ name: "First" }]);
  });

  it("a create racing a rename onto the same letter gets a 409", async () => {
    const renamed = await prisma.category.create({ data: { name: "Renamed", letter: "A" } });
    const result = await racing(
      (tx) => tx.category.update({ where: { id: renamed.id }, data: { letter: "K" } }),
      () => categories.create(call("POST", { name: "Created", letter: "K" })),
    );
    expect(result).toMatchObject(conflict);
    expect(await prisma.category.findMany({ where: { letter: "K" } })).toMatchObject([{ name: "Renamed" }]);
  });

  it("a rename racing a create onto the same letter gets a 409", async () => {
    const renamed = await prisma.category.create({ data: { name: "Renamed", letter: "A" } });
    const result = await racing(
      (tx) => tx.category.create({ data: { name: "Created", letter: "K" } }),
      () => categories.update(call("PUT", { name: "Renamed", letter: "K" }, renamed.id)),
    );
    expect(result).toMatchObject(conflict);
    expect(await prisma.category.findMany({ where: { letter: "K" } })).toMatchObject([{ name: "Created" }]);
  });

  it("a category created during review racing another with the same letter gets a 409", async () => {
    const result = await racing(
      (tx) => tx.category.create({ data: { name: "First", letter: "K" } }),
      () => resolveOrCreateCategory({ categoryName: "Second", categoryLetter: "k" }),
    );
    expect(result).toMatchObject(conflict);
    expect(await prisma.category.count({ where: { letter: "K" } })).toBe(1);
  });
});

describeDb("an active category's name belongs to one category", () => {
  it("a create racing a create with the same name gets a 409", async () => {
    const result = await racing(
      (tx) => tx.category.create({ data: { name: "Tools", letter: "K" } }),
      () => categories.create(call("POST", { name: "Tools", letter: "L" })),
    );
    expect(result).toMatchObject({ status: "rejected", reason: { status: 409, message: "A category with that name already exists" } });
    expect(await prisma.category.findMany({ where: { name: "Tools", archivedAt: null } })).toMatchObject([{ letter: "K" }]);
  });
});

describeDb("an active subcategory's number and name belong to one subcategory", () => {
  let categoryId: number;
  beforeEach(async () => {
    categoryId = (await prisma.category.create({ data: { name: "Cat", letter: "S" } })).id;
  });
  const active = () => prisma.subcategory.findMany({ where: { categoryId, archivedAt: null }, orderBy: { id: "asc" } });

  it("a create racing a create with the same number gets a 409", async () => {
    const result = await racing(
      (tx) => tx.subcategory.create({ data: { name: "First", number: 5, categoryId } }),
      () => subcategories.create(call("POST", { name: "Second", number: 5, categoryId })),
    );
    expect(result).toMatchObject(conflict);
    expect(await active()).toMatchObject([{ name: "First", number: 5 }]);
  });

  it("an unarchive racing a create with the same number gets a 409", async () => {
    const archived = await prisma.subcategory.create({ data: { name: "Old", number: 5, categoryId, archivedAt: new Date() } });
    const result = await racing(
      (tx) => tx.subcategory.create({ data: { name: "New", number: 5, categoryId } }),
      () => subcategories.unarchive(call("POST", {}, archived.id)),
    );
    expect(result).toMatchObject(conflict);
    expect(await active()).toMatchObject([{ name: "New", number: 5 }]);
  });

  it("a create racing a create with the same name gets a 409", async () => {
    const result = await racing(
      (tx) => tx.subcategory.create({ data: { name: "Bolts", number: 1, categoryId } }),
      () => subcategories.create(call("POST", { name: "Bolts", number: 2, categoryId })),
    );
    expect(result).toMatchObject(conflict);
    expect(await active()).toMatchObject([{ name: "Bolts", number: 1 }]);
  });

  it("a rename racing a create with the same name gets a 409", async () => {
    const renamed = await prisma.subcategory.create({ data: { name: "Nuts", number: 1, categoryId } });
    const result = await racing(
      (tx) => tx.subcategory.create({ data: { name: "Bolts", number: 2, categoryId } }),
      () => subcategories.update(call("PUT", { name: "Bolts" }, renamed.id)),
    );
    expect(result).toMatchObject(conflict);
    expect(await active()).toMatchObject([{ name: "Nuts" }, { name: "Bolts" }]);
  });

  it("a subcategory created during review racing another with the same number gets a 409", async () => {
    const result = await racing(
      (tx) => tx.subcategory.create({ data: { name: "First", number: 5, categoryId } }),
      () => resolveOrCreateSubcategory({ subcategoryName: "Second", subcategoryNumber: 5, categoryId }),
    );
    expect(result).toMatchObject(conflict);
    expect(await active()).toHaveLength(1);
  });

  it("an archived subcategory doesn't block an active one's number or name", async () => {
    await prisma.subcategory.create({ data: { name: "Bolts", number: 5, categoryId, archivedAt: new Date() } });
    await subcategories.create(call("POST", { name: "Bolts", number: 5, categoryId }));
    expect(await active()).toMatchObject([{ name: "Bolts", number: 5 }]);
  });

  it("the same number and name are free in another category", async () => {
    const other = await prisma.category.create({ data: { name: "Other", letter: "T" } });
    await prisma.subcategory.create({ data: { name: "Bolts", number: 5, categoryId: other.id } });
    await subcategories.create(call("POST", { name: "Bolts", number: 5, categoryId }));
    expect(await active()).toMatchObject([{ name: "Bolts", number: 5 }]);
  });
});

describeDb("a Part ID carries its category's current letter", () => {
  let categoryId: number;
  let subcategoryId: number;
  beforeEach(async () => {
    categoryId = (await prisma.category.create({ data: { name: "Cat", letter: "A" } })).id;
    subcategoryId = (await prisma.subcategory.create({ data: { name: "Sub", number: 1, categoryId } })).id;
  });
  const widget = () => ({ name: "Widget", categoryId, subcategoryId, usageBehavior: "Durable" as const });
  const reletteredToK = (tx: Prisma.TransactionClient) => tx.category.update({ where: { id: categoryId }, data: { letter: "K" } });

  it("a letter change on a category with no items is saved, and its first item takes the new letter", async () => {
    await expect(categories.update(call("PUT", { name: "Cat", letter: "k" }, categoryId))).resolves.toMatchObject({ Category: { id: categoryId, letter: "K" } });
    expect(await prisma.category.findUniqueOrThrow({ where: { id: categoryId } })).toMatchObject({ name: "Cat", letter: "K" });
    expect(await createItem(widget())).toMatchObject({ gtin13: buildGtin13("K", 1, 1) });
  });

  it("a create racing a letter change takes the new letter", async () => {
    const result = await racing(reletteredToK, () => createItem(widget()));
    expect(result).toMatchObject({ status: "fulfilled", value: { gtin13: buildGtin13("K", 1, 1) } });
  });

  it("an approval racing a letter change takes the new letter", async () => {
    const { gtin13 } = await allocateNextProvisionalGtin();
    const proposal = await createProvisionalItem({
      provisionalGtin13: gtin13, orgId: "org-1", orgName: "Org One", localUserId: 1, proposedName: "Widget",
      proposedCategoryId: categoryId, proposedSubcategoryId: subcategoryId, proposedUsageBehavior: "Durable",
    });
    const result = await racing(reletteredToK, () => approveProvisionalProposal(proposal.id, 1, {}));
    expect(result).toMatchObject({ status: "fulfilled", value: { realGtin13: buildGtin13("K", 1, 1) } });
  });

  it("a letter change racing a create gets a 409", async () => {
    const ctx = await resolveItemContext(widget());
    const result = await racing(
      (tx) => allocateAndInsertItem(ctx, tx),
      () => categories.update(call("PUT", { name: "Cat", letter: "K" }, categoryId)),
    );
    expect(result).toMatchObject(conflict);
    expect(await prisma.category.findUniqueOrThrow({ where: { id: categoryId } })).toMatchObject({ letter: "A" });
  });
});
