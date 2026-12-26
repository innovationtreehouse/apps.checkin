import { apply, create } from "@checkin/lifecycle";
import { conflictOnUniqueRace, db } from "../db";
import { createProposalRepository } from "../repositories/proposal";
import { createCatalogRepository } from "../repositories/catalog";
import { nextProvisionalSequenceId } from "../db/sequence";
import { usageBehaviorEnum } from "../db/schema";
import type { ProvisionalItem, UsageBehavior } from "../db/schema";
import { buildProvisionalGtin13, isProvisionalGtin13, parseProvisionalSequence } from "../lib/gtin";
import { ServiceError } from "@checkin/component-kit";
import { ITEM_NAME_TAKEN, allocateAndInsertItem, resolveItemContext } from "./itemService";
import { emitOrgEvent, transactionWithEvents } from "./orgEventService";
import { getCanonicalConversion, isItemArchived } from "./referenceMatchingService";
import { canMove, type MoveRecord } from "../workflows/engine";
import { itemReferenceProposalMachine } from "../workflows/item-reference-proposal.machine";
import { provisionalProposalMachine } from "../workflows/provisional-proposal.machine";

const proposalRepo = createProposalRepository(db);
const catalogRepo = createCatalogRepository(db);

export interface CreateProvisionalItemParams {
  provisionalGtin13: string;
  orgId: string;
  orgName: string;
  localUserId: number;
  proposedName: string;
  proposedCategoryId?: number;
  proposedSubcategoryId?: number;
  proposedUsageBehavior: string;
  partNumber?: string;
  manufacturer?: string;
  retailer?: string;
  conversionFactor?: number;
}

export interface ApproveProvisionalProposalOverrides {
  name?: string;
  categoryId?: number;
  subcategoryId?: number;
  usageBehavior?: string;
}

const ALREADY_REVIEWED = "Proposal was already reviewed";

/** A provisional GTIN is accepted only in its canonical form and only for a sequence this catalog allocated. */
async function assertAllocatedProvisionalGtin(gtin13: string): Promise<void> {
  const seq = isProvisionalGtin13(gtin13) ? parseProvisionalSequence(gtin13) : NaN;
  const canonical = Number.isInteger(seq) && seq >= 0 && buildProvisionalGtin13(seq) === gtin13;
  const allocated = canonical && (await db.provisionalPartSequence.findUnique({ where: { id: seq } })) !== null;
  if (!allocated) throw new ServiceError(400, "provisionalGtin13 is not an allocated provisional GTIN");
}

export async function allocateNextProvisionalGtin(): Promise<{ gtin13: string }> {
  const seqId = await nextProvisionalSequenceId();
  return { gtin13: buildProvisionalGtin13(seqId) };
}

export async function createProvisionalItem(
  params: CreateProvisionalItemParams
): Promise<ProvisionalItem> {
  if (!(usageBehaviorEnum as readonly string[]).includes(params.proposedUsageBehavior)) {
    throw new ServiceError(400, `proposedUsageBehavior must be one of: ${usageBehaviorEnum.join(", ")}`);
  }
  await assertAllocatedProvisionalGtin(params.provisionalGtin13);
  if (params.proposedSubcategoryId != null) {
    const sub = await catalogRepo.findSubcategoryById(params.proposedSubcategoryId);
    if (sub?.categoryId !== params.proposedCategoryId) {
      throw new ServiceError(400, "proposedSubcategoryId must belong to proposedCategoryId");
    }
  }

  return db.$transaction(async (tx) => {
    const created = await create(tx, provisionalProposalMachine, {
      provisionalGtin13: params.provisionalGtin13,
      orgId: params.orgId,
      orgName: params.orgName,
      localUserId: params.localUserId,
      proposedName: params.proposedName,
      proposedCategoryId: params.proposedCategoryId ?? null,
      proposedSubcategoryId: params.proposedSubcategoryId ?? null,
      proposedUsageBehavior: params.proposedUsageBehavior as UsageBehavior,
      partNumber: params.partNumber ?? null,
      manufacturer: params.manufacturer ?? null,
      retailer: params.retailer ?? null,
      conversionFactor: params.conversionFactor ?? 1,
    });
    return tx.provisionalItem.findUniqueOrThrow({ where: created });
  });
}

export function approveProvisionalProposal(
  proposalId: number,
  userId: number,
  overrides: ApproveProvisionalProposalOverrides,
  username?: string
): Promise<{ realGtin13: string }> {
  return conflictOnUniqueRace(() => approveOnce(proposalId, userId, overrides, username), ITEM_NAME_TAKEN);
}

async function approveOnce(
  proposalId: number,
  userId: number,
  overrides: ApproveProvisionalProposalOverrides,
  username?: string
): Promise<{ realGtin13: string }> {
  const proposal = await proposalRepo.findProvisionalItemById(proposalId);
  if (!proposal) throw new ServiceError(404, "Proposal not found");

  const catId = overrides.categoryId ?? proposal.proposedCategoryId;
  const subId = overrides.subcategoryId ?? proposal.proposedSubcategoryId;

  if (!canMove(provisionalProposalMachine, proposal.status, "approve")) throw new ServiceError(409, ALREADY_REVIEWED);
  if (!catId || !subId) throw new ServiceError(400, `[provisionalProposal] Cannot apply 'APPROVE' in state '${proposal.status}'`);

  const finalName = overrides.name ?? proposal.proposedName;
  const finalUsageBehavior = overrides.usageBehavior ?? proposal.proposedUsageBehavior;

  if (!(usageBehaviorEnum as readonly string[]).includes(finalUsageBehavior)) {
    throw new ServiceError(400, "Invalid usageBehavior");
  }

  const itemCtx = await resolveItemContext({
    name: finalName,
    categoryId: catId,
    subcategoryId: subId,
    usageBehavior: finalUsageBehavior as UsageBehavior,
  });

  const now = new Date();

  return transactionWithEvents(async (tx) => {
    const approved = await apply(tx, provisionalProposalMachine, { id: proposalId }, "approve", {
      actor: userId,
      with: { reviewedByUserId: userId, reviewedAt: now },
      record: (): MoveRecord => ({ orgId: proposal.orgId }),
    });
    if (!approved.applied) throw new ServiceError(409, ALREADY_REVIEWED);

    const created = await allocateAndInsertItem(itemCtx, tx, userId, username);
    await tx.provisionalItem.update({ where: { id: proposalId }, data: { resultGtin13: created.gtin13 } });

    await proposalRepo.createProvisionalItemMappingLog(tx, {
      orgId: proposal.orgId,
      provisionalGtin13: proposal.provisionalGtin13,
      realGtin13: created.gtin13,
      mappedAt: now,
      mappedByUserId: userId,
      mappingType: "approved_new",
    });

    await emitOrgEvent(tx, proposal.orgId, {
      eventType: "provisional_approved",
      version: 1,
      provisionalGtin13: proposal.provisionalGtin13,
      realGtin13: created.gtin13,
      name: itemCtx.name,
      // The new item's canonical factor = the factor the human entered on the
      // provisional proposal at intake. version 1: brand-new item.
      conversionFactor: proposal.conversionFactor,
      conversionVersion: 1,
    });

    if (proposal.partNumber || proposal.manufacturer || proposal.retailer) {
      await create(tx, itemReferenceProposalMachine, {
        gtin13: created.gtin13,
        orgId: proposal.orgId,
        orgName: proposal.orgName,
        localUserId: proposal.localUserId,
        partNumber: proposal.partNumber?.trim() || null,
        manufacturer: proposal.manufacturer?.trim() || null,
        retailer: proposal.retailer?.trim() || null,
        conversionFactor: proposal.conversionFactor,
      });
    }

    return { realGtin13: created.gtin13 };
  });
}

export async function rejectProvisionalProposal(
  proposalId: number,
  userId: number,
  reason: string
): Promise<void> {
  const proposal = await proposalRepo.findProvisionalItemById(proposalId);
  if (!proposal) throw new ServiceError(404, "Proposal not found");
  if (!canMove(provisionalProposalMachine, proposal.status, "reject")) throw new ServiceError(409, ALREADY_REVIEWED);

  const now = new Date();
  await transactionWithEvents(async (tx) => {
    const rejected = await apply(tx, provisionalProposalMachine, { id: proposalId }, "reject", {
      actor: userId,
      with: { reviewedByUserId: userId, reviewedAt: now, rejectionReason: reason },
      record: (): MoveRecord => ({ orgId: proposal.orgId, note: reason }),
    });
    if (!rejected.applied) throw new ServiceError(409, ALREADY_REVIEWED);
    await emitOrgEvent(tx, proposal.orgId, {
      eventType: "provisional_rejected",
      version: 1,
      provisionalGtin13: proposal.provisionalGtin13,
      rejectionReason: reason,
    });
  });
}

export async function mapProvisionalToExisting(
  proposalId: number,
  userId: number,
  realGtin13: string
): Promise<void> {
  const proposal = await proposalRepo.findProvisionalItemById(proposalId);
  if (!proposal) throw new ServiceError(404, "Proposal not found");
  if (!canMove(provisionalProposalMachine, proposal.status, "mapToExisting")) throw new ServiceError(409, ALREADY_REVIEWED);
  if (!(await catalogRepo.findActiveItemByGtin13(realGtin13))) throw new ServiceError(400, "Item not found in catalog");

  const now = new Date();
  await transactionWithEvents(async (tx) => {
    const mapped = await apply(tx, provisionalProposalMachine, { id: proposalId }, "mapToExisting", {
      actor: userId,
      with: { reviewedByUserId: userId, reviewedAt: now, resultGtin13: realGtin13 },
      record: (): MoveRecord => ({ orgId: proposal.orgId }),
    });
    if (!mapped.applied) throw new ServiceError(409, ALREADY_REVIEWED);
    if (await isItemArchived(tx, realGtin13)) throw new ServiceError(400, "Item not found in catalog");

    // Canonical conversion of the EXISTING real item — the consumer compares this
    // against the factor its provisional stock was counted under to decide whether
    // the quantities are directly summable or need human reconciliation.
    const canonical = await getCanonicalConversion(tx, realGtin13);

    await proposalRepo.createProvisionalItemMappingLog(tx, {
      orgId: proposal.orgId,
      provisionalGtin13: proposal.provisionalGtin13,
      realGtin13,
      mappedAt: now,
      mappedByUserId: userId,
      mappingType: "mapped_to_existing",
    });

    await emitOrgEvent(tx, proposal.orgId, {
      eventType: "provisional_mapped_to_existing",
      version: 1,
      provisionalGtin13: proposal.provisionalGtin13,
      realGtin13,
      conversionFactor: canonical.conversionFactor,
      conversionVersion: canonical.conversionVersion,
    });
  });
}
