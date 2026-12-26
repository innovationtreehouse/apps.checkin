import { Prisma } from "../generated/prisma/client";
import { apply, create } from "@checkin/lifecycle";
import { db } from "../db";
import { createProposalRepository } from "../repositories/proposal";
import { createCatalogRepository } from "../repositories/catalog";
import { createConversionChallengeRepository } from "../repositories/conversionChallenge";
import { createItemReferenceRepository } from "../repositories/itemReference";
import { ItemReferenceProposalStatus, type ItemReferenceProposal } from "../db/schema";

const proposalRepo = createProposalRepository(db);
const catalogRepo = createCatalogRepository(db);

const ALREADY_REVIEWED = "Proposal was already reviewed";
import { ServiceError, settleCounts } from "@checkin/component-kit";
import { canMove, type MoveRecord } from "../workflows/engine";
import { itemReferenceProposalMachine } from "../workflows/item-reference-proposal.machine";
import { normalizeDescription } from "../lib/normalizeDescription";
import { emitOrgEvent, transactionWithEvents } from "./orgEventService";
import { assertNoReferenceConflict, isItemArchived } from "./referenceMatchingService";

/** The host nav's pill counts: every org's open items in the queues a catalog manager reviews. A failed count is left out. */
export async function getNavCounts(): Promise<
  Partial<Record<"pendingProvisionalItems" | "pendingItemReferences" | "unresolvedConflicts" | "pendingChallenges", number>>
> {
  return settleCounts("catalog", {
    pendingProvisionalItems: () => proposalRepo.countPendingProvisionalItems(),
    pendingItemReferences: () => proposalRepo.countPendingItemReferenceProposals(),
    unresolvedConflicts: () => createItemReferenceRepository(db).countUnresolvedConflicts(),
    pendingChallenges: () => createConversionChallengeRepository(db).countPending(),
  });
}

export interface CreateItemReferenceProposalParams {
  gtin13: string;
  orgId: string;
  orgName: string;
  localUserId: number;
  partNumber?: string;
  description?: string;
  retailer?: string;
  manufacturer?: string;
  conversionFactor?: number;
}

export async function createItemReferenceProposal(
  params: CreateItemReferenceProposalParams
): Promise<ItemReferenceProposal> {
  const item = await catalogRepo.findItemByGtin13(params.gtin13);
  if (!item) throw new ServiceError(404, "Item not found");

  return db.$transaction(async (tx) => {
    const created = await create(tx, itemReferenceProposalMachine, {
      gtin13: params.gtin13,
      orgId: params.orgId,
      orgName: params.orgName,
      localUserId: params.localUserId,
      partNumber: params.partNumber?.trim() || null,
      description: params.description?.trim() || null,
      retailer: params.retailer?.trim() || null,
      manufacturer: params.manufacturer?.trim() || null,
      conversionFactor: params.conversionFactor ?? 1.0,
    });
    return tx.itemReferenceProposal.findUniqueOrThrow({ where: created });
  });
}

type MatchFields = Pick<ItemReferenceProposal, "partNumber" | "manufacturer" | "retailer" | "description">;

type CandidateSpec = {
  partNumber?: string;
  manufacturer?: string | null;
  retailer?: string;
  description?: string;
};

function getSupersessionCandidateSpecs(approved: MatchFields): CandidateSpec[] {
  const specs: CandidateSpec[] = [];

  if (approved.partNumber && approved.manufacturer && approved.retailer) {
    specs.push({ partNumber: approved.partNumber, manufacturer: approved.manufacturer });
    specs.push({ partNumber: approved.partNumber, retailer: approved.retailer, manufacturer: null });
  } else if (approved.partNumber && approved.manufacturer) {
    specs.push({ partNumber: approved.partNumber, manufacturer: approved.manufacturer });
  } else if (approved.partNumber && approved.retailer) {
    specs.push({ partNumber: approved.partNumber, retailer: approved.retailer });
  }

  if (approved.description && approved.manufacturer) {
    specs.push({ description: approved.description, manufacturer: approved.manufacturer });
  }

  return specs;
}

function specMatchesCandidate(spec: CandidateSpec, candidate: MatchFields): boolean {
  if (spec.partNumber !== undefined && candidate.partNumber !== spec.partNumber) return false;
  if (spec.manufacturer !== undefined && candidate.manufacturer !== spec.manufacturer) return false;
  if (spec.retailer !== undefined && candidate.retailer !== spec.retailer) return false;
  if (spec.description !== undefined && candidate.description !== spec.description) return false;
  return true;
}

export function proposalSupersedes(approved: MatchFields, candidate: MatchFields): boolean {
  return getSupersessionCandidateSpecs(approved).some((spec) => specMatchesCandidate(spec, candidate));
}

function specToPrismaClause(spec: CandidateSpec): Prisma.ItemReferenceProposalWhereInput {
  const clause: Prisma.ItemReferenceProposalWhereInput = {};
  if (spec.partNumber !== undefined) clause.partNumber = spec.partNumber;
  if (spec.manufacturer !== undefined) clause.manufacturer = spec.manufacturer ?? null;
  if (spec.retailer !== undefined) clause.retailer = spec.retailer;
  if (spec.description !== undefined) clause.description = spec.description;
  return clause;
}

export function buildSupersessionMatchClause(
  proposal: MatchFields
): Prisma.ItemReferenceProposalWhereInput | undefined {
  const clauses = getSupersessionCandidateSpecs(proposal).map(specToPrismaClause);
  return clauses.length > 0 ? { OR: clauses } : undefined;
}

export async function approveItemReferenceProposal(proposalId: number, userId: number, username?: string): Promise<void> {
  const proposal = await proposalRepo.findItemReferenceProposalById(proposalId);
  if (!proposal) throw new ServiceError(404, "Proposal not found");
  if (!canMove(itemReferenceProposalMachine, proposal.status, "approve")) throw new ServiceError(409, ALREADY_REVIEWED);

  const matchClause = buildSupersessionMatchClause(proposal);

  await transactionWithEvents(async (tx) => {
    const reviewedAt = new Date();
    // An archived item's new reference is born archived: it holds no lookup key, so it can't conflict
    // and can't supersede another item's proposal for the same part.
    const itemArchived = await isItemArchived(tx, proposal.gtin13);
    const supersededWhere: Prisma.ItemReferenceProposalWhereInput | undefined = matchClause
      ? { status: ItemReferenceProposalStatus.pending, id: { not: proposalId }, ...(itemArchived ? { gtin13: proposal.gtin13 } : {}), ...matchClause }
      : undefined;
    const toSupersede = supersededWhere ? await proposalRepo.findManyItemReferenceProposalsToSupersede(tx, supersededWhere) : [];
    await proposalRepo.lockItemReferenceProposals(tx, [proposalId, ...toSupersede.map((row) => row.id)]);

    const approved = await apply(tx, itemReferenceProposalMachine, { id: proposalId }, "approve", {
      actor: userId,
      with: { reviewedByUserId: userId, reviewedAt },
      record: (): MoveRecord => ({ orgId: proposal.orgId }),
    });
    if (!approved.applied) throw new ServiceError(409, ALREADY_REVIEWED);
    if (!itemArchived) await assertNoReferenceConflict(tx, proposal.gtin13, proposal);

    await tx.itemReference.create({
      data: {
        gtin13: proposal.gtin13,
        partNumber: proposal.partNumber,
        descriptionNormalized: proposal.description ? normalizeDescription(proposal.description) : null,
        retailer: proposal.retailer,
        manufacturer: proposal.manufacturer,
        conversionFactor: proposal.conversionFactor,
        createdByUserId: userId,
        updatedByUserId: userId,
        createdByUsername: username ?? null,
        updatedByUsername: username ?? null,
        archivedAt: itemArchived ? reviewedAt : null,
      },
    });

    await emitOrgEvent(tx, proposal.orgId, {
      eventType: "item_reference_proposal_approved",
      version: 1,
      proposalId,
      gtin13: proposal.gtin13,
      partNumber: proposal.partNumber,
      manufacturer: proposal.manufacturer,
      retailer: proposal.retailer,
    });

    const reason = `Superseded by approved proposal #${proposalId}`;
    for (const row of toSupersede) {
      const superseded = await apply(tx, itemReferenceProposalMachine, { id: row.id }, "supersede", {
        actor: userId,
        with: { reviewedByUserId: userId, reviewedAt, rejectionReason: reason, supersededByProposalId: proposalId },
        record: (): MoveRecord => ({ orgId: row.orgId, note: reason }),
      });
      // Another reviewer decided this one first: it keeps that decision, and has no supersession to announce.
      if (!superseded.applied) continue;
      await emitOrgEvent(tx, row.orgId, {
        eventType: "item_reference_proposal_superseded",
        version: 1,
        proposalId: row.id,
        supersededByProposalId: proposalId,
      });
    }
  });
}

export async function rejectItemReferenceProposal(
  proposalId: number,
  userId: number,
  reason: string
): Promise<void> {
  const proposal = await proposalRepo.findItemReferenceProposalById(proposalId);
  if (!proposal) throw new ServiceError(404, "Proposal not found");
  if (!canMove(itemReferenceProposalMachine, proposal.status, "reject")) throw new ServiceError(409, ALREADY_REVIEWED);

  await transactionWithEvents(async (tx) => {
    const rejected = await apply(tx, itemReferenceProposalMachine, { id: proposalId }, "reject", {
      actor: userId,
      with: { reviewedByUserId: userId, reviewedAt: new Date(), rejectionReason: reason },
      record: (): MoveRecord => ({ orgId: proposal.orgId, note: reason }),
    });
    if (!rejected.applied) throw new ServiceError(409, ALREADY_REVIEWED);
    await emitOrgEvent(tx, proposal.orgId, {
      eventType: "item_reference_proposal_rejected",
      version: 1,
      proposalId,
      gtin13: proposal.gtin13,
      rejectionReason: reason,
    });
  });
}
