/**
 * @jest-environment node
 */
/**
 * A paid program order with no checkout attributes, when the buyer's household awaits
 * payment in two programs it could pay for: the reconciler picks neither.
 */
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import prisma from "@/lib/prisma";
import { activateProgramEnrollment } from "@/lib/programs/activateEnrollment";
import { raisePaymentException } from "../reconcile/exceptions";
import { reconcileForwardProgram } from "../reconcile/program";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findMany: jest.fn() },
        program: { findMany: jest.fn() },
        programParticipant: { findFirst: jest.fn(), findMany: jest.fn() },
        paymentException: { findFirst: jest.fn() },
    },
}));
jest.mock("../reconcile/exceptions", () => ({ raisePaymentException: jest.fn() }));
jest.mock("@/lib/programs/activateEnrollment", () => ({ activateProgramEnrollment: jest.fn(), refuseReversedActivation: jest.fn() }));
jest.mock("@/lib/programs/memberDiscountCode", () => ({ unentitledMemberCodeUse: jest.fn() }));
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/shopifyRead/client", () => ({ orderAttr: () => null, orderLines: jest.fn(async () => [{ variantId: "V1", quantity: 1, currentQuantity: 1 }]) }));

const order: MirrorOrder = {
    orderGid: "gid://shopify/Order/900", legacyId: "900", name: "#1042", customerEmail: "pat@example.com", financialStatus: "PAID",
    totalCents: 5000, subtotalCents: 5000, totalRefundedCents: 0, discountCents: 0, discountCodes: [],
    processedAt: null, cancelledAt: null, updatedAt: new Date(), lastSyncedAt: new Date(), noteAttributes: null,
};

it("activates nobody and raises the order for the Board, naming both programs", async () => {
    (prisma.programParticipant.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.person.findMany as jest.Mock).mockResolvedValue([{ householdId: 3 }]);
    (prisma.programParticipant.findMany as jest.Mock).mockResolvedValue([
        { programId: 7, personId: 41, program: { shopifyVariantId: "V1", claimantShopifyVariantId: null } },
        { programId: 8, personId: 42, program: { shopifyVariantId: null, claimantShopifyVariantId: "V1" } },
    ]);
    (prisma.program.findMany as jest.Mock).mockResolvedValue([{ id: 7, name: "Robotics" }, { id: 8, name: "Chess" }]);

    expect(await reconcileForwardProgram(order)).toBe(true);

    expect(raisePaymentException).toHaveBeenCalledTimes(1);
    expect(raisePaymentException).toHaveBeenCalledWith("UNMATCHED_ORDER", { shopifyOrderId: "900", reason: expect.stringContaining("Robotics, Chess") });
    expect(activateProgramEnrollment).not.toHaveBeenCalled();
});
