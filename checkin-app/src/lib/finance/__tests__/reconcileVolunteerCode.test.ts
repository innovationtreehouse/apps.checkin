/**
 * @jest-environment node
 */
/**
 * A missed webhook ends where the webhook would: a membership order that used the
 * volunteer code activates, and the code is raised to the Board only when the
 * household is not a volunteer family.
 */
import type { MirrorOrder } from "@/lib/shopifyRead/client";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findFirst: jest.fn(), findUnique: jest.fn() },
        auditLog: { findFirst: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        membershipYearVariant: { findMany: jest.fn() },
        orgMembership: { findUnique: jest.fn() },
    },
}));
jest.mock("@/lib/membership/payment", () => ({ activateByProcessId: jest.fn() }));
jest.mock("@/lib/shopifyRead/client", () => ({
    orderAttr: (o: MirrorOrder, key: string) => o.noteAttributes?.find((a) => a.key === key)?.value ?? null,
    orderLineVariantIds: jest.fn(),
}));
jest.mock("../reconcile/exceptions", () => ({ raisePaymentException: jest.fn() }));

import prisma from "@/lib/prisma";
import { activateByProcessId } from "@/lib/membership/payment";
import { orderLineVariantIds } from "@/lib/shopifyRead/client";
import { raisePaymentException } from "../reconcile/exceptions";
import { reconcileForwardMembership, VOLUNTEER_CODE_UNENTITLED } from "../reconcile/membership";

const order = {
    orderGid: "gid://shopify/Order/77",
    legacyId: "77",
    financialStatus: "PAID",
    cancelledAt: null,
    totalRefundedCents: 0,
    processedAt: new Date("2026-11-01T00:00:00Z"),
    discountCodes: ["volfam"],
    noteAttributes: [{ key: "Membership_Process_ID", value: "5" }],
} as unknown as MirrorOrder;

function given(isVolunteerFamily: boolean) {
    jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(
        { id: 5, status: "PENDING_PAYMENT", orgMembershipId: 9 } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findUnique>>,
    );
    jest.mocked(prisma.auditLog.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue(
        { orgMembershipYearBoundary: null, volunteerFamilyDiscountCode: "VOLFAM" } as Awaited<ReturnType<typeof prisma.boardSettings.findUnique>>,
    );
    jest.mocked(prisma.membershipYearVariant.findMany).mockResolvedValue(
        [{ shopifyVariantId: "v-2026", membershipYear: 2026 }] as Awaited<ReturnType<typeof prisma.membershipYearVariant.findMany>>,
    );
    jest.mocked(prisma.orgMembership.findUnique).mockResolvedValue(
        { isVolunteerFamily } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>,
    );
    jest.mocked(orderLineVariantIds).mockResolvedValue(["v-2026"]);
    jest.mocked(activateByProcessId).mockResolvedValue({ outcome: "active" } as Awaited<ReturnType<typeof activateByProcessId>>);
}

beforeEach(() => jest.clearAllMocks());

it("activates a non-volunteer household's order that used the volunteer code, and raises the code", async () => {
    given(false);

    await expect(reconcileForwardMembership(order)).resolves.toBe(true);

    expect(raisePaymentException).toHaveBeenCalledTimes(1);
    expect(raisePaymentException).toHaveBeenCalledWith("DISCOUNT_UNAUTHORIZED", { shopifyOrderId: "77", processId: 5, reason: VOLUNTEER_CODE_UNENTITLED });
    expect(activateByProcessId).toHaveBeenCalledWith(5, "77", { appliesToYear: 2026 });
});

it("activates a volunteer family's order that used the volunteer code and raises nothing", async () => {
    given(true);

    await expect(reconcileForwardMembership(order)).resolves.toBe(true);

    expect(raisePaymentException).not.toHaveBeenCalled();
    expect(activateByProcessId).toHaveBeenCalledWith(5, "77", { appliesToYear: 2026 });
});
