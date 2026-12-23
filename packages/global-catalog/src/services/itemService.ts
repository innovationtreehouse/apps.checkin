import { Prisma } from "../generated/prisma/client";
import { conflictOnUniqueRace, db } from "../db";
import { createCatalogRepository } from "../repositories/catalog";
import type { UsageBehavior } from "../db/schema";

const catalogRepo = createCatalogRepository(db);
import { buildGtin13 } from "../lib/gtin";
import { ServiceError } from "@checkin/component-kit";

type Tx = Prisma.TransactionClient;

export const ITEM_NAME_TAKEN = "An item with that name already exists";

export interface CreateItemParams {
  name: string;
  categoryId: number;
  subcategoryId: number;
  usageBehavior: UsageBehavior;
  createdByUserId?: number;
  createdByUsername?: string;
}

export interface ResolvedItemContext {
  name: string;
  categoryId: number;
  subcategoryId: number;
  usageBehavior: UsageBehavior;
}

export interface CreatedItem {
  gtin13: string;
  sequence: number;
}

export async function resolveItemContext(params: CreateItemParams): Promise<ResolvedItemContext> {
  const cat = await catalogRepo.findCategoryById(params.categoryId);
  if (!cat) throw new ServiceError(404, "Category not found");

  const sub = await catalogRepo.findSubcategoryById(params.subcategoryId);
  if (!sub) throw new ServiceError(404, "Subcategory not found");
  if (sub.categoryId !== params.categoryId) throw new ServiceError(400, "Subcategory does not belong to the selected category");

  const name = params.name.trim();
  if (!name) throw new ServiceError(400, "Item name is required");
  const duplicate = await catalogRepo.findItemByName(name);
  if (duplicate) throw new ServiceError(409, ITEM_NAME_TAKEN);

  return {
    name,
    categoryId: cat.id,
    subcategoryId: sub.id,
    usageBehavior: params.usageBehavior,
  };
}

export async function allocateAndInsertItem(
  ctx: ResolvedItemContext,
  tx: Tx,
  createdByUserId?: number,
  createdByUsername?: string
): Promise<CreatedItem> {
  // Holds the category and subcategory rows until tx ends, so neither can be archived, nor the letter change, under the new item.
  const [category] = await tx.$queryRaw<{ letter: string; archived: boolean }[]>`
    SELECT letter, archived_at IS NOT NULL AS archived FROM categories WHERE id = ${ctx.categoryId} FOR SHARE`;
  if (!category) throw new ServiceError(404, "Category not found");
  if (category.archived) throw new ServiceError(409, "This category is archived, so new items can't be added to it");
  const [subcategory] = await tx.$queryRaw<{ number: number; archived: boolean }[]>`
    SELECT number, archived_at IS NOT NULL AS archived FROM subcategories WHERE id = ${ctx.subcategoryId} FOR SHARE`;
  if (!subcategory) throw new ServiceError(404, "Subcategory not found");
  if (subcategory.archived) throw new ServiceError(409, "This subcategory is archived, so new items can't be added to it");
  const subcategoryNumber = subcategory.number;

  // Part IDs encode the subcategory number, not its id, so archived subcategories with that number count too.
  const agg = await tx.item.aggregate({
    _max: { sequence: true },
    where: { categoryId: ctx.categoryId, subcategory: { number: subcategoryNumber } },
  });
  const nextSeq = (agg._max.sequence ?? 0) + 1;
  if (nextSeq >= 9999) throw new ServiceError(400, "Sequence number limit reached for this category/subcategory");

  const gtin13 = buildGtin13(category.letter, subcategoryNumber, nextSeq);
  await tx.item.create({
    data: {
      gtin13,
      name: ctx.name,
      categoryId: ctx.categoryId,
      subcategoryId: ctx.subcategoryId,
      sequence: nextSeq,
      usageBehavior: ctx.usageBehavior,
      createdByUserId: createdByUserId ?? null,
      updatedByUserId: createdByUserId ?? null,
      createdByUsername: createdByUsername ?? null,
      updatedByUsername: createdByUsername ?? null,
    },
  });
  // Note: allocateAndInsertItem uses the transaction client directly for sequence safety

  return { gtin13, sequence: nextSeq };
}

export async function createItem(params: CreateItemParams): Promise<CreatedItem> {
  return conflictOnUniqueRace(async () => {
    const ctx = await resolveItemContext(params);
    return db.$transaction((tx) => allocateAndInsertItem(ctx, tx, params.createdByUserId, params.createdByUsername));
  }, "An item with that name or sequence already exists");
}
