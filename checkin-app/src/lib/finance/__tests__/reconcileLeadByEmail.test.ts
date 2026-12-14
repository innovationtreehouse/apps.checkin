/**
 * @jest-environment node
 */
/**
 * An order with no checkout attributes falls back to the household leads whose email
 * matches the order's customer email.
 */
import type { MirrorOrder } from "@/lib/shopifyRead/client";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/membership/payment", () => ({ activateByProcessId: jest.fn() }));
jest.mock("@/lib/membership/boardAlerts", () => ({ enqueueBoardPaymentException: jest.fn() }));
jest.mock("@/lib/shopify/stock", () => ({ adjustProgramInventory: jest.fn() }));
jest.mock("@/lib/programs/memberDiscountCode", () => ({ unentitledMemberCodeUse: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/programs/activateEnrollment", () => ({ activateProgramEnrollment: jest.fn() }));
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/shopifyRead/client", () => ({
    orderAttr: (o: MirrorOrder, key: string) => o.noteAttributes?.find((a) => a.key === key)?.value ?? null,
    orderLines: jest.fn().mockResolvedValue([]),
}));

import prisma from "@/lib/prisma";
import { reconcileForwardMembership } from "../reconcile/membership";
import { reconcileForwardProgram } from "../reconcile/program";

const findLeads = jest.fn();

const unattributedOrder: MirrorOrder = {
    orderGid: "gid://shopify/Order/901", legacyId: "", name: null, customerEmail: " Pat@Example.com ", financialStatus: "PAID",
    totalCents: 5000, subtotalCents: 5000, totalRefundedCents: 0, discountCents: 0, discountCodes: [],
    processedAt: null, cancelledAt: null, updatedAt: new Date("2026-10-16T09:00:00Z"),
    lastSyncedAt: new Date("2026-10-16T09:00:00Z"), noteAttributes: null,
};

const LEAD_BY_EMAIL = { where: { email: "pat@example.com", isHouseholdLead: true }, select: { householdId: true } };

beforeEach(() => {
    jest.clearAllMocks();
    findLeads.mockResolvedValue([]);
    Object.assign(prisma, { person: { findMany: findLeads } });
});

it("a membership order looks up the leads with the order's email", async () => {
    await expect(reconcileForwardMembership(unattributedOrder)).resolves.toBe(false);
    expect(findLeads.mock.calls).toStrictEqual([[LEAD_BY_EMAIL]]);
});

it("a program order looks up the leads with the order's email", async () => {
    await expect(reconcileForwardProgram(unattributedOrder)).resolves.toBe(false);
    expect(findLeads.mock.calls).toStrictEqual([[LEAD_BY_EMAIL]]);
});
