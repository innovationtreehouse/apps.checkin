/**
 * Item route factories. Returns Item rows WITH their category / subcategory
 * relations (the host stripper recurses them); clients read `item.category.name`.
 * Pagination meta (total/pages) is not carried in the model bag; the list UI
 * reads the total from `count` below.
 */
import { httpError, mapServiceErrors, pageParams, parseBody, query } from "@checkin/component-kit";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client";
import { createCatalogRepository, itemSearch } from "../repositories/catalog";
import { usageBehaviorEnum } from "../db/schema";
import { ITEM_NAME_TAKEN, createItem } from "../services/itemService";
import { conflictOnUniqueRace } from "../db";
import { getDb, getPrincipal } from "../runtime";
import type { CatalogRouteHandler } from "../contract";

const repo = () => createCatalogRepository(getDb());

const createSchema = z.object({
  name: z.string().trim().min(1),
  categoryId: z.number().int().positive(),
  subcategoryId: z.number().int().positive(),
  usageBehavior: z.enum(usageBehaviorEnum),
});
const updateSchema = z
  .object({
    name: z.string().trim().min(1),
    usageBehavior: z.enum(usageBehaviorEnum).optional(),
  })
  .strict();

/** The item filter shared by the list and its count, so page totals match rows. */
function itemWhere(sp: URLSearchParams): Prisma.ItemWhereInput {
  const includeArchived = sp.get("includeArchived") === "true";
  const q = sp.get("q")?.trim() ?? "";
  const where: Prisma.ItemWhereInput = {};
  if (!includeArchived) where.archivedAt = null;
  if (q) where.OR = itemSearch(q);
  return where;
}

export const list: CatalogRouteHandler = async ({ req }) => {
  const sp = query(req);
  const { page, limit } = pageParams(sp);
  const sortByParam = sp.get("sortBy");
  const sortBy = sortByParam === "id" || sortByParam === "category" ? sortByParam : "name";
  const sortDir: Prisma.SortOrder = sp.get("sortDir") === "desc" ? "desc" : "asc";

  const where = itemWhere(sp);
  const orderBy: Prisma.ItemOrderByWithRelationInput[] =
    sortBy === "id"
      ? [{ gtin13: sortDir }]
      : sortBy === "category"
        ? [{ category: { name: sortDir } }, { subcategory: { name: sortDir } }, { name: sortDir }]
        : [{ name: sortDir }];

  const { rows } = await repo().listItemsPaginated({ where, orderBy, page, limit });
  return { Item: rows };
};

// Count of items matching the same q/includeArchived filter as `list`, for the
// paginated UI's page count. Returns the synthetic CatalogItemCount model bag
// ({ total } — public); a scalar can't ride a Prisma model bag.
export const count: CatalogRouteHandler = async ({ req }) => {
  const total = await repo().countItems(itemWhere(query(req)));
  return { CatalogItemCount: { total } };
};

export const get: CatalogRouteHandler = async ({ params }) => {
  const item = await repo().findItemByGtin13WithIncludes(params.gtin13);
  if (!item) throw httpError(404, "Item not found");
  return { Item: item };
};

export const create: CatalogRouteHandler = async ({ req }) => {
  const parsed = await parseBody(req, createSchema);
  const principal = await getPrincipal();
  const created = await mapServiceErrors(() =>
    createItem({ ...parsed, createdByUserId: principal.id, createdByUsername: principal.name ?? undefined }),
  );
  const item = await repo().findItemByGtin13WithIncludes(created.gtin13);
  return { Item: item };
};

export const update: CatalogRouteHandler = async ({ req, params }) => {
  const { gtin13 } = params;
  const r = repo();
  if (!(await r.findItemByGtin13(gtin13))) throw httpError(404, "Item not found");
  const { name, usageBehavior } = await parseBody(req, updateSchema);
  const principal = await getPrincipal();
  await conflictOnUniqueRace(async () => {
    if (await r.findItemByNameExcluding(name, gtin13)) throw httpError(409, ITEM_NAME_TAKEN);
    await r.updateItem(gtin13, {
      name,
      ...(usageBehavior ? { usageBehavior } : {}),
      updatedAt: new Date(),
      updatedByUserId: principal.id,
      updatedByUsername: principal.name,
    });
  }, ITEM_NAME_TAKEN);
  return { Item: await r.findItemByGtin13WithIncludes(gtin13) };
};

const UNARCHIVE_NAME_TAKEN = "Cannot unarchive: an active item already has this name. Rename this item first.";

async function setArchived(gtin13: string, archivedAt: Date | null, wantArchived: boolean) {
  const r = repo();
  const existing = await r.findItemByGtin13(gtin13);
  if (!existing) throw httpError(404, "Item not found");
  if (wantArchived && existing.archivedAt) throw httpError(409, "Item is already archived");
  if (!wantArchived && !existing.archivedAt) throw httpError(409, "Item is not archived");
  const principal = await getPrincipal();
  await conflictOnUniqueRace(async () => {
    // An archived item may share a name; it must be renamed before it can rejoin the active catalog.
    if (!wantArchived && (await r.findItemByNameExcluding(existing.name, gtin13))) {
      throw httpError(409, UNARCHIVE_NAME_TAKEN);
    }
    await r.updateItem(gtin13, {
      archivedAt,
      updatedAt: new Date(),
      updatedByUserId: principal.id,
      updatedByUsername: principal.name,
    });
  }, UNARCHIVE_NAME_TAKEN);
  return { Item: await r.findItemByGtin13WithIncludes(gtin13) };
}

export const archive: CatalogRouteHandler = ({ params }) => setArchived(params.gtin13, new Date(), true);
export const unarchive: CatalogRouteHandler = ({ params }) => setArchived(params.gtin13, null, false);
