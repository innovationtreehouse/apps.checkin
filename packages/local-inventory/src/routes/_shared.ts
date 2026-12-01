import { db } from "../lib/db";

/** The org's provisional parts among these GTINs, for the names the catalog doesn't hold and the local-only mark. */
export function provisionalNames(orgId: string, gtin13s: readonly string[]) {
  return db.inventoryProvisionalItem.findMany({
    where: { orgId, provisionalGtin13: { in: [...new Set(gtin13s)] } },
    select: { provisionalGtin13: true, name: true, status: true },
  });
}
