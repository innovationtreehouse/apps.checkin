import prisma from "@/lib/prisma";

/** The seat an order spent on a person, for a fixture that writes their paid place directly instead of activating it. */
export async function spendFixtureSeat(programId: number, personId: number, shopifyOrderId: string): Promise<void> {
    await prisma.programOrderSeat.createMany({ data: [{ shopifyOrderId, programId, personId }], skipDuplicates: true });
}
