/** Subcategory route factories. */
import { httpError, parseBody, parseId, query } from "@checkin/component-kit";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client";
import { createCatalogRepository } from "../repositories/catalog";
import { conflictOnUniqueRace } from "../db";
import { getDb } from "../runtime";
import type { CatalogRouteHandler } from "../contract";

const repo = () => createCatalogRepository(getDb());

const NAME_TAKEN = "A subcategory with that name already exists in this category";
const NUMBER_OR_NAME_TAKEN = "An active subcategory with that number or name already exists in this category";

const createSchema = z.object({
  // trim before min(1) so a whitespace-only name is rejected, not created empty.
  name: z.string().trim().min(1),
  number: z.number().int().min(1).max(99),
  categoryId: z.number().int().positive(),
});
const updateSchema = z.object({ name: z.string().trim().min(1) });

export const list: CatalogRouteHandler = async ({ req }) => {
  const sp = query(req);
  const includeArchived = sp.get("includeArchived") === "true";
  const categoryIdStr = sp.get("categoryId");
  const categoryId = categoryIdStr ? parseId(categoryIdStr, "categoryId") : undefined;

  const archivedFilter: Prisma.SubcategoryWhereInput = includeArchived ? {} : { archivedAt: null };
  const where = categoryId !== undefined ? { ...archivedFilter, categoryId } : archivedFilter;
  return { Subcategory: await repo().listSubcategories(where) };
};

export const create: CatalogRouteHandler = async ({ req }) => {
  const { name, number, categoryId } = await parseBody(req, createSchema);
  const r = repo();
  if (!(await r.findCategoryById(categoryId))) throw httpError(404, "Category not found");
  const trimmedName = name.trim();
  return conflictOnUniqueRace(async () => {
    if (await r.findActiveSubcategoryByNumber(number, categoryId)) {
      throw httpError(409, "A subcategory with that number already exists in this category");
    }
    if (await r.findActiveSubcategoryByName(trimmedName, categoryId)) {
      throw httpError(409, NAME_TAKEN);
    }
    return { Subcategory: await r.createSubcategory({ name: trimmedName, number, categoryId }) };
  }, NUMBER_OR_NAME_TAKEN);
};

export const update: CatalogRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const { name } = await parseBody(req, updateSchema);
  const r = repo();
  const existing = await r.findSubcategoryById(id);
  if (!existing) throw httpError(404, "Subcategory not found");
  if (await r.findItemInSubcategory(id)) {
    throw httpError(409, "Cannot rename: items exist in this subcategory");
  }
  const trimmedName = name.trim();
  return conflictOnUniqueRace(async () => {
    if (
      trimmedName !== existing.name &&
      (await r.findActiveSubcategoryByNameExcluding(trimmedName, existing.categoryId, id))
    ) {
      throw httpError(409, NAME_TAKEN);
    }
    return { Subcategory: await r.updateSubcategory(id, { name: trimmedName }) };
  }, NAME_TAKEN);
};

export const archive: CatalogRouteHandler = async ({ params }) => {
  const id = parseId(params.id);
  const r = repo();
  const existing = await r.findSubcategoryById(id);
  if (!existing) throw httpError(404, "Subcategory not found");
  if (existing.archivedAt) throw httpError(409, "Subcategory already archived");
  return { Subcategory: await r.updateSubcategory(id, { archivedAt: new Date() }) };
};

export const unarchive: CatalogRouteHandler = async ({ params }) => {
  const id = parseId(params.id);
  const r = repo();
  const existing = await r.findSubcategoryById(id);
  if (!existing) throw httpError(404, "Subcategory not found");
  if (!existing.archivedAt) throw httpError(409, "Subcategory is not archived");
  return conflictOnUniqueRace(async () => {
    if (await r.findActiveSubcategoryByNumberExcluding(existing.number, existing.categoryId, id)) {
      throw httpError(409, "Cannot unarchive: another active subcategory uses this number in the category");
    }
    if (await r.findActiveSubcategoryByNameExcluding(existing.name, existing.categoryId, id)) {
      throw httpError(409, "Cannot unarchive: another active subcategory uses this name in the category");
    }
    return { Subcategory: await r.updateSubcategory(id, { archivedAt: null }) };
  }, NUMBER_OR_NAME_TAKEN);
};
