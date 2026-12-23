import prisma from "@/lib/prisma";

/**
 * Reconciler-detected payment problems still open or acknowledged. Only the Board acts on
 * one, so everyone else gets 0.
 */
export async function openPaymentProblems(user: { isBoardMember?: boolean }): Promise<number> {
    if (!user.isBoardMember) return 0;
    return prisma.paymentException.count({ where: { status: { in: ["OPEN", "ACKNOWLEDGED"] } } });
}
