import { applySteps } from "@checkin/lifecycle";
import { db } from "../db";
import { createItemReferenceRepository } from "../repositories/itemReference";
import { createCatalogRepository } from "../repositories/catalog";
import type { ConflictResolution } from "../db/schema";

const itemRefRepo = createItemReferenceRepository(db);
const catalogRepo = createCatalogRepository(db);
import { ServiceError } from "@checkin/component-kit";
import { formatGtinDisplay } from "../lib/gtin";
import { ANSWERS, conflictResolutionMachine } from "../workflows/conflict-resolution.machine";
import type { MoveRecord } from "../workflows/engine";
import { assertNoReferenceConflict, isItemArchived } from "./referenceMatchingService";

const ALREADY_RESOLVED = "Conflict was already resolved";

export interface ReportConflictParams {
  orgId: string;
  itemReferenceId: number;
  existingGtin13: string;
  proposedGtin13: string;
  manufacturer?: string;
  retailer?: string;
  partNumber?: string;
  description?: string;
  receiptId: string;
  lineItemId: number;
}

export async function reportConflict(params: ReportConflictParams): Promise<{ id: number }> {
  const gtins = [params.existingGtin13, params.proposedGtin13];
  const foundItems = await catalogRepo.findItemsByGtins(gtins);
  const foundSet = new Set(foundItems.map((r) => r.gtin13));
  for (const gtin of gtins) {
    if (!foundSet.has(gtin)) throw new ServiceError(400, `Part ID not found: ${formatGtinDisplay(gtin)}`);
  }

  const row = await itemRefRepo.createReferenceConflict({
    orgId: params.orgId,
    itemReferenceId: params.itemReferenceId,
    existingGtin13: params.existingGtin13,
    proposedGtin13: params.proposedGtin13,
    manufacturer: params.manufacturer ?? null,
    retailer: params.retailer ?? null,
    partNumber: params.partNumber ?? null,
    description: params.description ?? null,
    receiptId: params.receiptId,
    lineItemId: params.lineItemId,
  });

  return { id: row.id };
}

function auditNote(raisedGtin13: string, currentGtin13: string, proposedGtin13: string): string | undefined {
  if (currentGtin13 === proposedGtin13) return `Raised against ${formatGtinDisplay(raisedGtin13)}; the part is already on ${formatGtinDisplay(proposedGtin13)}, so there was nothing left to decide.`;
  if (currentGtin13 !== raisedGtin13) return `Raised against ${formatGtinDisplay(raisedGtin13)}; decided against ${formatGtinDisplay(currentGtin13)}, where the part was when resolved.`;
  return undefined;
}

/**
 * Resolves a conflict against `shownExistingGtin13`, the item the reviewer saw.
 * The row keeps the item it was decided against; the audit note keeps the one raised.
 */
export async function resolveConflict(
  conflictId: number,
  userId: number,
  resolution: ConflictResolution,
  shownExistingGtin13: string,
  username?: string,
): Promise<void> {
  const conflict = await itemRefRepo.findConflictById(conflictId);
  if (!conflict) throw new ServiceError(404, "Conflict not found");
  if (conflictResolutionMachine.classify(conflict) !== "open") throw new ServiceError(409, ALREADY_RESOLVED);

  await db.$transaction(async (tx) => {
    const ref = await createItemReferenceRepository(tx).findByIdForUpdate(conflict.itemReferenceId);
    if (!ref) throw new ServiceError(404, "Conflict not found");

    const resolved = await applySteps(tx, conflictResolutionMachine, { id: conflictId }, ANSWERS[resolution], {
      actor: userId,
      with: { resolvedByUserId: userId, existingGtin13: ref.gtin13 },
      record: (): MoveRecord => ({ orgId: conflict.orgId, note: auditNote(conflict.existingGtin13, ref.gtin13, conflict.proposedGtin13) }),
    });
    if (!resolved.applied) throw new ServiceError(409, ALREADY_RESOLVED);
    if (ref.gtin13 !== shownExistingGtin13) {
      throw new ServiceError(409, "This part moved to another item while the conflict was open. The conflict has been reloaded; please review it again.");
    }

    if (resolution === "use_proposed" && ref.gtin13 !== conflict.proposedGtin13) {
      if (await isItemArchived(tx, conflict.proposedGtin13)) {
        throw new ServiceError(409, "The proposed item is archived, so the part can't move to it");
      }
      if (!ref.archivedAt) {
        await assertNoReferenceConflict(
          tx,
          conflict.proposedGtin13,
          { partNumber: ref.partNumber, manufacturer: ref.manufacturer, retailer: ref.retailer, description: ref.descriptionNormalized },
          ref.id,
        );
      }
      await tx.itemReference.update({
        where: { id: conflict.itemReferenceId },
        data: { gtin13: conflict.proposedGtin13, updatedByUserId: userId, updatedByUsername: username ?? null },
      });
    }
  });
}
