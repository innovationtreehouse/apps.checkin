/**
 * Category route factories. Thin: parse → repo → model bag. The host's
 * handler() runs admission + the stripper over the returned `{ Category }` bag.
 */
import { httpError, parseBody, parseId, query } from "@checkin/component-kit";
import { z } from "zod";
import { createCatalogRepository } from "../repositories/catalog";
import { conflictOnUniqueRace } from "../db";
import { getDb } from "../runtime";
import type { CatalogRouteHandler } from "../contract";

const repo = () => createCatalogRepository(getDb());

const LETTER_TAKEN = "A category with that letter already exists";
const NAME_TAKEN = "A category with that name already exists";
const LETTER_OR_NAME_TAKEN = "A category with that letter or name already exists";

const bodySchema = z.object({
  // trim before min(1) so a whitespace-only name is rejected, not created empty.
  name: z.string().trim().min(1),
  letter: z
    .string()
    .regex(/^[A-Z]$/i, "letter must be a single A-Z letter")
    .transform((s) => s.toUpperCase()),
});

export const list: CatalogRouteHandler = async ({ req }) => {
  const includeArchived = query(req).get("includeArchived") === "true";
  return { Category: await repo().listCategories(includeArchived) };
};

export const create: CatalogRouteHandler = async ({ req }) => {
  const { name, letter } = await parseBody(req, bodySchema);
  const r = repo();
  const trimmedName = name.trim();
  return conflictOnUniqueRace(async () => {
    // Archived categories still own their letter: their items' GTINs carry it.
    if (await r.findCategoryByLetter(letter)) {
      throw httpError(409, LETTER_TAKEN);
    }
    if (await r.findActiveCategoryByName(trimmedName)) {
      throw httpError(409, NAME_TAKEN);
    }
    return { Category: await r.createCategory({ name: trimmedName, letter }) };
  }, LETTER_OR_NAME_TAKEN);
};

export const update: CatalogRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const { name, letter } = await parseBody(req, bodySchema);
  const r = repo();
  const trimmedName = name.trim();
  return conflictOnUniqueRace(() => getDb().$transaction(async (tx) => {
    // Item creates read the letter under FOR SHARE, so none can land under the letter this replaces.
    await tx.$queryRaw`SELECT 1 FROM categories WHERE id = ${id} FOR UPDATE`;
    const existing = await tx.category.findUnique({ where: { id } });
    if (!existing) throw httpError(404, "Category not found");

    if (existing.letter !== letter) {
      if (await tx.item.findFirst({ where: { categoryId: id }, select: { gtin13: true } })) {
        throw httpError(409, "Cannot change letter: items exist in this category");
      }
      if (await r.findCategoryByLetterExcluding(letter, id)) {
        throw httpError(409, LETTER_TAKEN);
      }
    }
    if (existing.name !== trimmedName && (await r.findActiveCategoryByNameExcluding(trimmedName, id))) {
      throw httpError(409, NAME_TAKEN);
    }
    return { Category: await tx.category.update({ where: { id }, data: { name: trimmedName, letter } }) };
  }), LETTER_OR_NAME_TAKEN);
};

export const archive: CatalogRouteHandler = async ({ params }) => {
  const id = parseId(params.id);
  const r = repo();
  const existing = await r.findCategoryById(id);
  if (!existing) throw httpError(404, "Category not found");
  if (existing.archivedAt) throw httpError(409, "Category already archived");
  return { Category: await r.updateCategory(id, { archivedAt: new Date() }) };
};

export const unarchive: CatalogRouteHandler = async ({ params }) => {
  const id = parseId(params.id);
  const r = repo();
  const existing = await r.findCategoryById(id);
  if (!existing) throw httpError(404, "Category not found");
  if (!existing.archivedAt) throw httpError(409, "Category is not archived");
  return conflictOnUniqueRace(async () => {
    if (await r.findActiveCategoryByNameExcluding(existing.name, id)) {
      throw httpError(409, "Cannot unarchive: another active category uses this name");
    }
    return { Category: await r.updateCategory(id, { archivedAt: null }) };
  }, NAME_TAKEN);
};
