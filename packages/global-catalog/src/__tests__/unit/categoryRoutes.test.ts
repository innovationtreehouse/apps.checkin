import { beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import * as categories from "../../routes/categories";
import * as subcategories from "../../routes/subcategories";
import type { CatalogRouteCtx } from "../../contract";

const UNKNOWN_ID = 999_999;
const write = (body: object, id?: number): CatalogRouteCtx => ({
  req: new Request("http://test/api/catalog", { method: "POST", body: JSON.stringify(body) }),
  params: id === undefined ? {} : { id: String(id) },
});
const read = (search = ""): CatalogRouteCtx => ({ req: new Request(`http://test/api/catalog?${search}`), params: {} });
const names = (rows: unknown) => (rows as { name: string }[]).map((r) => r.name);

const addCategory = (name: string, letter: string, archivedAt: Date | null = null) =>
  prisma.category.create({ data: { name, letter, archivedAt } });
const addSubcategory = (categoryId: number, name: string, number: number, archivedAt: Date | null = null) =>
  prisma.subcategory.create({ data: { categoryId, name, number, archivedAt } });
const categoryRow = (id: number) => prisma.category.findUniqueOrThrow({ where: { id } });
const subcategoryRow = (id: number) => prisma.subcategory.findUniqueOrThrow({ where: { id } });

beforeEach(resetDb);

describeDb("categories", () => {
  const listed = async (search?: string) => names((await categories.list(read(search))).Category);

  it("lists active categories by name, and archived ones only when asked", async () => {
    await addCategory("Tools", "T");
    await addCategory("Electrical", "E");
    await addCategory("Lumber", "L", new Date());
    expect(await listed()).toEqual(["Electrical", "Tools"]);
    expect(await listed("includeArchived=true")).toEqual(["Electrical", "Lumber", "Tools"]);
  });

  it("creates one with a trimmed name and an upper-case letter", async () => {
    await categories.create(write({ name: "  Tools ", letter: "t" }));
    expect(await prisma.category.findMany()).toMatchObject([{ name: "Tools", letter: "T", archivedAt: null }]);
  });

  it.each([
    ["a blank name", { name: "   ", letter: "T" }],
    ["a two-letter code", { name: "Tools", letter: "TT" }],
    ["a digit as the letter", { name: "Tools", letter: "7" }],
  ])("refuses %s", async (_label, body) => {
    await expect(categories.create(write(body))).rejects.toMatchObject({ status: 400 });
    expect(await prisma.category.count()).toBe(0);
  });

  it("changes the name and letter of a category with no items", async () => {
    const { id } = await addCategory("Tools", "T");
    await categories.update(write({ name: "Hand Tools", letter: "h" }, id));
    expect(await categoryRow(id)).toMatchObject({ name: "Hand Tools", letter: "H" });
  });

  it("refuses renaming onto another active category's name", async () => {
    await addCategory("Electrical", "E");
    const { id } = await addCategory("Tools", "T");
    await expect(categories.update(write({ name: "Electrical", letter: "T" }, id))).rejects.toMatchObject({
      status: 409,
      message: "A category with that name already exists",
    });
    expect((await categoryRow(id)).name).toBe("Tools");
  });

  it("archives and unarchives, refusing to do either twice", async () => {
    const { id } = await addCategory("Tools", "T");
    await expect(categories.unarchive(write({}, id))).rejects.toMatchObject({ status: 409, message: "Category is not archived" });

    await categories.archive(write({}, id));
    const { archivedAt } = await categoryRow(id);
    expect(archivedAt).not.toBeNull();
    await expect(categories.archive(write({}, id))).rejects.toMatchObject({ status: 409, message: "Category already archived" });
    expect((await categoryRow(id)).archivedAt).toEqual(archivedAt);

    await categories.unarchive(write({}, id));
    expect((await categoryRow(id)).archivedAt).toBeNull();
  });

  it("refuses unarchiving while another active category uses the name", async () => {
    const { id } = await addCategory("Tools", "T", new Date());
    await addCategory("Tools", "U");
    await expect(categories.unarchive(write({}, id))).rejects.toMatchObject({
      status: 409,
      message: "Cannot unarchive: another active category uses this name",
    });
    expect((await categoryRow(id)).archivedAt).not.toBeNull();
  });

  it("answers 404 for an unknown category", async () => {
    await expect(categories.update(write({ name: "Tools", letter: "T" }, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
    await expect(categories.archive(write({}, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
    await expect(categories.unarchive(write({}, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("subcategories", () => {
  let tools: number;
  let electrical: number;
  const listed = async (search?: string) => names((await subcategories.list(read(search))).Subcategory);

  beforeEach(async () => {
    tools = (await addCategory("Tools", "T")).id;
    electrical = (await addCategory("Electrical", "E")).id;
  });

  it("lists active ones by number, for one category or all, and archived ones only when asked", async () => {
    await addSubcategory(tools, "Power", 3);
    await addSubcategory(tools, "Hand", 1);
    await addSubcategory(tools, "Retired", 2, new Date());
    await addSubcategory(electrical, "Wire", 5);
    expect(await listed()).toEqual(["Hand", "Power", "Wire"]);
    expect(await listed(`categoryId=${tools}`)).toEqual(["Hand", "Power"]);
    expect(await listed(`categoryId=${tools}&includeArchived=true`)).toEqual(["Hand", "Retired", "Power"]);
  });

  it("refuses a malformed category filter instead of listing everything", async () => {
    await expect(subcategories.list(read("categoryId=abc"))).rejects.toMatchObject({ status: 400 });
  });

  it("creates one in its category", async () => {
    await subcategories.create(write({ name: " Hand ", number: 1, categoryId: tools }));
    expect(await prisma.subcategory.findMany()).toMatchObject([{ name: "Hand", number: 1, categoryId: tools }]);
  });

  it.each([
    ["number 0", 0],
    ["number 100", 100],
    ["a fractional number", 1.5],
  ])("refuses %s", async (_label, number) => {
    await expect(subcategories.create(write({ name: "Hand", number, categoryId: tools }))).rejects.toMatchObject({ status: 400 });
    expect(await prisma.subcategory.count()).toBe(0);
  });

  it("refuses renaming one that has items", async () => {
    const { id } = await addSubcategory(tools, "Hand", 1);
    await prisma.item.create({ data: { gtin13: "0011111111116", name: "Hammer", categoryId: tools, subcategoryId: id, sequence: 1, usageBehavior: "Durable" } });
    await expect(subcategories.update(write({ name: "Manual" }, id))).rejects.toMatchObject({
      status: 409,
      message: "Cannot rename: items exist in this subcategory",
    });
    expect((await subcategoryRow(id)).name).toBe("Hand");
  });

  it("archives and unarchives, refusing to do either twice", async () => {
    const { id } = await addSubcategory(tools, "Hand", 1);
    await expect(subcategories.unarchive(write({}, id))).rejects.toMatchObject({ status: 409, message: "Subcategory is not archived" });

    await subcategories.archive(write({}, id));
    const { archivedAt } = await subcategoryRow(id);
    expect(archivedAt).not.toBeNull();
    await expect(subcategories.archive(write({}, id))).rejects.toMatchObject({ status: 409, message: "Subcategory already archived" });
    expect((await subcategoryRow(id)).archivedAt).toEqual(archivedAt);

    await subcategories.unarchive(write({}, id));
    expect((await subcategoryRow(id)).archivedAt).toBeNull();
  });

  it("refuses unarchiving while an active one in its category uses the name", async () => {
    const { id } = await addSubcategory(tools, "Hand", 1, new Date());
    await addSubcategory(tools, "Hand", 2);
    await expect(subcategories.unarchive(write({}, id))).rejects.toMatchObject({
      status: 409,
      message: "Cannot unarchive: another active subcategory uses this name in the category",
    });
    expect((await subcategoryRow(id)).archivedAt).not.toBeNull();
  });

  it("answers 404 for an unknown category or subcategory", async () => {
    await expect(subcategories.create(write({ name: "Hand", number: 1, categoryId: UNKNOWN_ID }))).rejects.toMatchObject({ status: 404 });
    await expect(subcategories.update(write({ name: "Hand" }, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
    await expect(subcategories.archive(write({}, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
    await expect(subcategories.unarchive(write({}, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
  });
});
