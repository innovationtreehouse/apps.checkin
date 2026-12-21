import type { Prisma } from "../generated/prisma/client";
import { ConversionChallengeStatus } from "../db/schema";

export function createConversionChallengeRepository(db: Prisma.TransactionClient) {
  return {
    findById: (id: number) =>
      db.conversionChallenge.findFirst({ where: { id } }),

    findPendingByReferenceAndOrg: (itemReferenceId: number, orgId: string) =>
      db.conversionChallenge.findFirst({
        where: { itemReferenceId, orgId, status: ConversionChallengeStatus.pending },
      }),

    create: (data: Prisma.ConversionChallengeUncheckedCreateInput) =>
      db.conversionChallenge.create({ data }),

    countPending: () =>
      db.conversionChallenge.count({ where: { status: ConversionChallengeStatus.pending } }),

    async listPendingPaginated(page: number, limit: number) {
      const where = { status: ConversionChallengeStatus.pending };
      const [total, rows] = await Promise.all([
        db.conversionChallenge.count({ where }),
        db.conversionChallenge.findMany({
          where,
          include: {
            itemReference: {
              select: {
                partNumber: true, descriptionNormalized: true,
                manufacturer: true, retailer: true, gtin13: true,
                item: { select: { name: true } },
              },
            },
          },
          orderBy: { createdAt: "asc" },
          take: limit,
          skip: (page - 1) * limit,
        }),
      ]);
      return { total, rows };
    },
  };
}

export type ConversionChallengeRepository = ReturnType<typeof createConversionChallengeRepository>;
