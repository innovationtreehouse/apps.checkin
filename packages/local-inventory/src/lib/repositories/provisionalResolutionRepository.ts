import type { Db } from "../db/index";
import { isUniqueConstraintError } from "../db/index";
import { InventoryProvisionalResolutionKind, type InventoryProvisionalResolution } from "../db/schema";

export type ProvisionalResolutionInput =
  | {
      kind: typeof InventoryProvisionalResolutionKind.approved | typeof InventoryProvisionalResolutionKind.mapped_to_existing;
      realGtin13: string;
      sourceEventId?: number | null;
      conversionFactor?: number | null;
    }
  | {
      kind: typeof InventoryProvisionalResolutionKind.rejected;
      rejectionReason?: string | null;
    };

export function createProvisionalResolutionRepository(db: Db) {
  return {
    /**
     * Durably record (or re-record) the catalog resolution for a provisional GTIN, keyed on
     * the (orgId, provisionalGtin13) compound unique. Idempotent: a repeat delivery updates
     * the same row. A write that loses a P2002 create-race updates the winning row with its
     * own values.
     */
    async upsert(
      orgId: string,
      provisionalGtin13: string,
      data: ProvisionalResolutionInput,
    ): Promise<InventoryProvisionalResolution> {
      // Every column is set, so a re-recorded decision clears what the earlier one stored.
      const payload =
        data.kind === InventoryProvisionalResolutionKind.rejected
          ? { kind: data.kind, realGtin13: null, rejectionReason: data.rejectionReason ?? null, sourceEventId: null, conversionFactor: null }
          : {
              kind: data.kind,
              realGtin13: data.realGtin13,
              rejectionReason: null,
              sourceEventId: data.sourceEventId ?? null,
              conversionFactor: data.conversionFactor ?? null,
            };
      try {
        return await db.inventoryProvisionalResolution.upsert({
          where: { provisional_resolution_org_gtin_unique: { orgId, provisionalGtin13 } },
          create: { orgId, provisionalGtin13, ...payload },
          update: payload,
        });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          // Lost the create race: the row exists now.
          return db.inventoryProvisionalResolution.update({
            where: { provisional_resolution_org_gtin_unique: { orgId, provisionalGtin13 } },
            data: payload,
          });
        }
        throw err;
      }
    },

    async findByGtin(
      orgId: string,
      provisionalGtin13: string,
    ): Promise<InventoryProvisionalResolution | null> {
      return db.inventoryProvisionalResolution.findFirst({
        where: { orgId, provisionalGtin13 },
      });
    },
  };
}

export type ProvisionalResolutionRepository = ReturnType<typeof createProvisionalResolutionRepository>;
