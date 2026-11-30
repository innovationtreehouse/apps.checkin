/**
 * Org-item route factories. Rows carry their `location` / `backstockLocation`
 * relations, which the host stripper recurses into. Catalog item names are not
 * here — they live in the catalog's database — so reads carry the rows'
 * provisional parts, whose names are, and search asks the catalog which GTINs a name matches.
 */
import { formatGtinDisplay, isValidGtin13, parseGtinInput } from "@checkin/gtin";
import { catalogSettingsMessage, httpError, mapServiceErrors, parseBody, query } from "@checkin/component-kit";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client";
import { db } from "../lib/db";
import { catalogHasActiveItem, catalogSearchGtins, getOrgId, getPrincipal, getServices, unlocatedWhere } from "../runtime";
import type { InventoryRouteHandler } from "../contract";
import { pageArgs, provisionalNames } from "./_shared";

const include = { location: true, backstockLocation: true } as const;

const quantity = z.number().int().min(0);
const locationRef = z.number().int().positive().nullable();
const createSchema = z.object({
  gtin13: z.string().refine(isValidGtin13, "gtin13 must be 13 digits with a valid check digit"),
  existingQuantity: quantity.optional(),
  desiredQuantity: quantity.optional(),
  locationId: locationRef.optional(),
  backstockLocationId: locationRef.optional(),
});
const updateSchema = createSchema
  .omit({ gtin13: true })
  .extend({
    expectedQuantity: quantity.optional(),
    expectedDesiredQuantity: quantity.optional(),
    expectedLocationId: locationRef.optional(),
    expectedBackstockLocationId: locationRef.optional(),
  })
  .strict();

/**
 * What the search box matches: GTIN, location, backstock, the GTIN a typed short ID stands for,
 * and `nameGtins`, the GTINs whose item name matched.
 */
export function itemSearch(q: string, nameGtins: readonly string[] = []): Prisma.OrgItemWhereInput[] {
  const gtin13 = parseGtinInput(q);
  return [
    { gtin13: { contains: q } },
    ...(gtin13 ? [{ gtin13 }] : []),
    ...(nameGtins.length ? [{ gtin13: { in: [...new Set(nameGtins)] } }] : []),
    { location: { name: { contains: q, mode: "insensitive" } } },
    { backstockLocation: { name: { contains: q, mode: "insensitive" } } },
  ];
}

/** How many catalog name matches a search uses; a broader query is cut there and its count says so. */
export const CATALOG_NAME_MATCHES = 200;

interface NameMatches {
  gtins: string[];
  /** The catalog had more than CATALOG_NAME_MATCHES name matches, so some were left out. */
  truncated: boolean;
}

/** GTINs whose catalog name or this org's provisional name contains q. A failed catalog search leaves catalog names out. */
async function nameMatchedGtins(orgId: string, q: string): Promise<NameMatches> {
  const [catalog, provisional] = await Promise.all([
    catalogSearchGtins(q, CATALOG_NAME_MATCHES + 1).catch((err: unknown) => {
      console.error("[local-inventory] catalog name search failed", err);
      return [];
    }),
    db.inventoryProvisionalItem.findMany({
      where: { orgId, name: { contains: q, mode: "insensitive" } },
      select: { provisionalGtin13: true },
    }),
  ]);
  return {
    gtins: [...catalog.slice(0, CATALOG_NAME_MATCHES), ...provisional.map((p) => p.provisionalGtin13)],
    truncated: catalog.length > CATALOG_NAME_MATCHES,
  };
}

/** The filter shared by the list and its count, so page totals match rows, and whether its name matches were cut. */
async function itemWhere(sp: URLSearchParams): Promise<{ where: Prisma.OrgItemWhereInput; truncated: boolean }> {
  const orgId = await getOrgId();
  const where: Prisma.OrgItemWhereInput = sp.get("unlocated") === "true" ? unlocatedWhere(orgId) : { orgId };
  const q = sp.get("q")?.trim();
  if (!q) return { where, truncated: false };
  const names = await nameMatchedGtins(orgId, q);
  where.OR = itemSearch(q, names.gtins);
  return { where, truncated: names.truncated };
}

/**
 * The list order from `sortBy` (gtin13, location or backstock) and `sortDir`, default part
 * number ascending. Names live in the catalog's database, so the list cannot order by name.
 */
export function itemOrderBy(sp: URLSearchParams): Prisma.OrgItemOrderByWithRelationInput[] {
  const dir: Prisma.SortOrder = sp.get("sortDir") === "desc" ? "desc" : "asc";
  switch (sp.get("sortBy")) {
    case "location": return [{ location: { name: dir } }, { gtin13: "asc" }];
    case "backstock": return [{ backstockLocation: { name: dir } }, { gtin13: "asc" }];
    default: return [{ gtin13: dir }];
  }
}

async function findItem(gtin13: string) {
  return db.orgItem.findFirst({ where: { orgId: await getOrgId(), gtin13 }, include });
}

export const list: InventoryRouteHandler = async ({ req }) => {
  const sp = query(req);
  const items = await db.orgItem.findMany({
    where: (await itemWhere(sp)).where,
    orderBy: itemOrderBy(sp),
    include,
    ...pageArgs(sp),
  });
  return { OrgItem: items, InventoryProvisionalItem: await provisionalNames(await getOrgId(), items.map((i) => i.gtin13)) };
};

export const count: InventoryRouteHandler = async ({ req }) => {
  const { where, truncated } = await itemWhere(query(req));
  return { InventoryCount: { total: await db.orgItem.count({ where }), truncated } };
};

export const get: InventoryRouteHandler = async ({ params }) => {
  const item = await findItem(params.gtin13);
  if (!item) throw httpError(404, "Organization item not found");
  return { OrgItem: item, InventoryProvisionalItem: await provisionalNames(item.orgId, [item.gtin13]) };
};

/** Throws the 503 a person reads when the catalog needs fixing: no catalog bound, or its database missing. */
function refuseCatalogSettings(err: unknown): void {
  const message = catalogSettingsMessage(err);
  if (message) throw httpError(503, message);
}

/**
 * Why a new write may not name this part, or null for an active catalog item or one of this
 * org's provisional parts that is pending or catalog-rejected (a local-only part). An approved or
 * mapped provisional's GTIN is dead: its stock lives on the real part.
 */
async function partRefusal(orgId: string, gtin13: string): Promise<string | null> {
  const provisional = await db.inventoryProvisionalItem.findFirst({ where: { orgId, provisionalGtin13: gtin13 }, select: { status: true, resolvedToGtin13: true } });
  if (provisional?.resolvedToGtin13) return `${formatGtinDisplay(gtin13)} is now ${formatGtinDisplay(provisional.resolvedToGtin13)}; pick that part instead`;
  if (provisional) return null;
  const id = formatGtinDisplay(gtin13);
  const active = await catalogHasActiveItem(gtin13).catch((err: unknown) => {
    refuseCatalogSettings(err);
    console.error("[local-inventory] catalog check failed", err);
    throw httpError(502, "The catalog couldn't be reached; try again");
  });
  return active ? null : `No active catalog item or pending provisional part has Part ID ${id}`;
}

export const create: InventoryRouteHandler = async ({ req }) => {
  const data = await parseBody(req, createSchema);
  const orgId = await getOrgId();
  const refusal = await partRefusal(orgId, data.gtin13);
  if (refusal) throw httpError(400, refusal);
  const principal = await getPrincipal();
  await mapServiceErrors(() =>
    getServices().inventoryService.createItem(orgId, data, principal.id, principal.name ?? undefined),
  );
  return { OrgItem: await findItem(data.gtin13) };
};

export const update: InventoryRouteHandler = async ({ req, params }) => {
  const data = await parseBody(req, updateSchema);
  const orgId = await getOrgId();
  const principal = await getPrincipal();
  await mapServiceErrors(() =>
    getServices().inventoryService.updateItem(orgId, params.gtin13, data, principal.id, principal.name ?? undefined),
  );
  return { OrgItem: await findItem(params.gtin13) };
};

export const remove: InventoryRouteHandler = async ({ params }) => {
  const orgId = await getOrgId();
  const principal = await getPrincipal();
  await mapServiceErrors(() =>
    getServices().inventoryService.deleteItem(orgId, params.gtin13, principal.id, principal.name ?? undefined),
  );
  return {};
};
