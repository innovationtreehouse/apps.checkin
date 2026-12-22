import { parseGtinInput } from "@checkin/gtin";
import type { Client, Tx } from "../db";
import type { Prisma } from "../generated/prisma/client";
import { ItemReferenceProposalStatus, ProvisionalItemStatus } from "../db/schema";

export function createProposalRepository(db: Client) {
  return {
    // ── Item Reference Proposals ──────────────────────────────────────────────

    findItemReferenceProposalById: (id: number) =>
      db.itemReferenceProposal.findFirst({ where: { id } }),

    findManyItemReferenceProposalsToSupersede: (tx: Tx, where: Prisma.ItemReferenceProposalWhereInput) =>
      tx.itemReferenceProposal.findMany({ where, select: { id: true, orgId: true }, orderBy: { id: "asc" } }),

    countPendingItemReferenceProposals: () =>
      db.itemReferenceProposal.count({ where: { status: ItemReferenceProposalStatus.pending } }),

    async listPendingItemReferenceProposalsPaginated(page: number, limit: number) {
      const where = { status: ItemReferenceProposalStatus.pending };
      const [total, rows] = await Promise.all([
        db.itemReferenceProposal.count({ where }),
        db.itemReferenceProposal.findMany({
          where,
          include: { item: { select: { name: true } } },
          orderBy: { proposedAt: "asc" },
          take: limit,
          skip: (page - 1) * limit,
        }),
      ]);
      return { total, rows };
    },

    // ── Provisional Items ─────────────────────────────────────────────────────

    findProvisionalItemById: (id: number) =>
      db.provisionalItem.findFirst({ where: { id } }),

    findOrgProvisionalItemByGtin13: (orgId: string, provisionalGtin13: string) =>
      db.provisionalItem.findFirst({
        where: { orgId, provisionalGtin13 },
        select: { status: true, proposedName: true, resultGtin13: true },
      }),

    /** Up to `take` of the org's pending or rejected provisional parts named like `q` in any case, or with the GTIN `q` is or whose short Part ID it is. */
    searchOrgOpenProvisionalItems: (orgId: string, q: string, take: number) =>
      db.provisionalItem.findMany({
        where: {
          orgId,
          status: { in: [ProvisionalItemStatus.pending, ProvisionalItemStatus.rejected] },
          OR: [{ proposedName: { contains: q, mode: "insensitive" } }, { provisionalGtin13: parseGtinInput(q) ?? q }],
        },
        select: { provisionalGtin13: true, proposedName: true, status: true },
        orderBy: [{ proposedName: "asc" }, { provisionalGtin13: "asc" }],
        take,
      }),

    countPendingProvisionalItems: () =>
      db.provisionalItem.count({ where: { status: ProvisionalItemStatus.pending } }),

    async listProvisionalItemsPaginated(page: number, limit: number) {
      const [total, rows] = await Promise.all([
        db.provisionalItem.count(),
        db.provisionalItem.findMany({
          orderBy: { proposedAt: "asc" },
          take: limit,
          skip: (page - 1) * limit,
        }),
      ]);
      return { total, rows };
    },

    // ── Provisional Item Mapping Log ──────────────────────────────────────────

    createProvisionalItemMappingLog: (tx: Tx, data: Prisma.ProvisionalItemMappingLogUncheckedCreateInput) =>
      tx.provisionalItemMappingLog.create({ data }),

    listProvisionalItemMappingLog: (orgId: string) =>
      db.provisionalItemMappingLog.findMany({
        where: { orgId },
        select: {
          id: true, provisionalGtin13: true, realGtin13: true,
          mappedAt: true, mappingType: true,
        },
        orderBy: { mappedAt: "asc" },
      }),
  };
}

export type ProposalRepository = ReturnType<typeof createProposalRepository>;
