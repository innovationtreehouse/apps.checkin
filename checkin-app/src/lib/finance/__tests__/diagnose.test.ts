/**
 * @jest-environment node
 */
/**
 * A payment problem stored without a reason gets one when the page loads, by walking
 * the reconciler's own matching. Causes read off the order alone come out as they did
 * when raised; causes that rest on the app's state are labelled as of now.
 */
import type { MirrorOrder } from "@/lib/shopifyRead/client";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/membership/payment", () => ({ activateByProcessId: jest.fn() }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardPaymentException: jest.fn() }));
jest.mock("@/lib/shopify/stock", () => ({ adjustProgramInventory: jest.fn() }));
jest.mock("@/lib/programs/memberDiscountCode", () => ({ unentitledMemberCodeUse: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/shopifyRead/client", () => ({
    orderAttr: (o: MirrorOrder, key: string) => o.noteAttributes?.find((a) => a.key === key)?.value ?? null,
    orderLines: jest.fn(),
    ordersByLegacyIds: jest.fn(),
}));

import prisma from "@/lib/prisma";
import * as mirror from "@/lib/shopifyRead/client";
import { diagnose, type DiagnosedRow } from "../reconcile/diagnose";

const PROGRAM = 7;

function order(over: Partial<MirrorOrder> = {}): MirrorOrder {
    return {
        orderGid: "gid://shopify/Order/900", legacyId: "900", name: "#1042", customerEmail: "pat@example.com", financialStatus: "PAID",
        totalCents: 5000, subtotalCents: 5000, totalRefundedCents: 0, discountCents: 0, discountCodes: [],
        processedAt: null, cancelledAt: null, updatedAt: new Date(), lastSyncedAt: new Date(), noteAttributes: null,
        ...over,
    };
}

const row = (over: Partial<DiagnosedRow> = {}): DiagnosedRow => ({ kind: "UNMATCHED_ORDER", processId: null, programId: null, personId: null, evidence: null, ...over });

const db = {
    orgMembershipProcess: { findUnique: jest.fn(), findMany: jest.fn() },
    programParticipant: { findMany: jest.fn(), findUnique: jest.fn(), count: jest.fn() },
    person: { findMany: jest.fn(), findUnique: jest.fn() },
    program: { findUnique: jest.fn(), findMany: jest.fn() },
    programOrderSeat: { findMany: jest.fn() },
};

beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(prisma, db);
    db.orgMembershipProcess.findUnique.mockResolvedValue(null);
    db.orgMembershipProcess.findMany.mockResolvedValue([]);
    db.programParticipant.findMany.mockResolvedValue([]);
    db.programParticipant.findUnique.mockResolvedValue(null);
    db.programParticipant.count.mockResolvedValue(1);
    // The buyer leads household 3, and every person asked about lives there.
    db.person.findMany.mockImplementation(async (args: { where: { email?: string } }) => (args.where.email ? [{ householdId: 3 }] : [{ householdId: 3 }]));
    db.person.findUnique.mockResolvedValue({ name: "Ava" });
    db.program.findUnique.mockResolvedValue({ shopifyVariantId: "V1", claimantShopifyVariantId: null });
    db.program.findMany.mockResolvedValue([]);
    db.programOrderSeat.findMany.mockResolvedValue([]);
    (mirror.orderLines as jest.Mock).mockResolvedValue([{ variantId: "V1", quantity: 1, currentQuantity: 1 }]);
    (mirror.ordersByLegacyIds as jest.Mock).mockResolvedValue([]);
});

describe("diagnose — an unmatched order", () => {
    it("says nothing was due on the application it was raised against, as of now", async () => {
        db.orgMembershipProcess.findUnique.mockResolvedValue({ status: "ACTIVE" });
        expect(await diagnose(row({ processId: 5 }), order())).toEqual({ reason: "Nothing was due on application #5: its status is active.", asOfNow: true });
    });

    it("reads an unreadable Membership_Process_ID off the order alone", async () => {
        const o = order({ noteAttributes: [{ key: "Membership_Process_ID", value: "abc" }] });
        expect(await diagnose(row(), o)).toEqual({ reason: "The order's Membership_Process_ID attribute is not a number, so it names no application.", asOfNow: false });
    });

    it("names an application that does not exist", async () => {
        const o = order({ noteAttributes: [{ key: "Membership_Process_ID", value: "77" }] });
        expect(await diagnose(row(), o)).toEqual({ reason: "The order names application #77, which does not exist.", asOfNow: true });
    });

    it("lists the buyer's applications when several await payment", async () => {
        db.orgMembershipProcess.findMany.mockResolvedValue([{ id: 12, orgMembershipId: 1 }, { id: 11, orgMembershipId: 2 }]);
        const { reason, asOfNow } = await diagnose(row(), order());
        expect(reason).toMatch(/buyer's household has 2 applications awaiting payment \(#11, #12\)/);
        expect(asOfNow).toBe(true);
    });

    it("reads unreadable program attributes off the order alone", async () => {
        const o = order({ noteAttributes: [{ key: "Program_ID", value: "x" }, { key: "CheckMeIn_Account_ID", value: "41" }] });
        expect(await diagnose(row(), o)).toEqual({
            reason: "The order's Program_ID or CheckMeIn_Account_ID attribute cannot be read, so it names no program or children.",
            asOfNow: false,
        });
    });

    it("names the programs when the buyer's pending enrollments span several", async () => {
        db.programParticipant.findMany.mockResolvedValue([
            { programId: 7, personId: 41, program: { shopifyVariantId: "V1", claimantShopifyVariantId: null } },
            { programId: 8, personId: 42, program: { shopifyVariantId: null, claimantShopifyVariantId: "V1" } },
        ]);
        db.program.findMany.mockResolvedValue([{ id: 7, name: "Robotics" }, { id: 8, name: "Chess" }]);
        const { reason, asOfNow } = await diagnose(row(), order());
        expect(reason).toMatch(/pending enrollments in 2 programs the order could pay for \(Robotics, Chess\)/);
        expect(asOfNow).toBe(true);
    });

    it("says an order bought straight from the store carries no signature, the same as when raised", async () => {
        db.programParticipant.findMany.mockImplementation(async (args: { where: { status?: string } }) =>
            args.where.status === "PENDING" ? [{ programId: PROGRAM, personId: 41, program: { shopifyVariantId: "V1", claimantShopifyVariantId: null } }] : [],
        );
        const { reason, asOfNow } = await diagnose(row(), order());
        expect(reason).toMatch(/^The order has no checkout signature: it was bought straight from the store/);
        expect(asOfNow).toBe(false);
    });

    it("says the order matches now when nothing stands in its way", async () => {
        expect(await diagnose(row(), order())).toEqual({ reason: "The order matches without a problem now; it may have been settled since it was raised.", asOfNow: true });
    });
});

describe("diagnose — seats", () => {
    it("names the other order and the person for a seat paid twice", async () => {
        db.programParticipant.findUnique.mockResolvedValue({ status: "ACTIVE", shopifyOrderId: "1038" });
        (mirror.ordersByLegacyIds as jest.Mock).mockResolvedValue([{ legacyId: "1038", name: "#1038" }]);
        expect(await diagnose(row({ kind: "DUPLICATE_PAYMENT", programId: PROGRAM, personId: 41 }), order())).toEqual({
            reason: "Seat already paid on #1038 for Ava; this order's 1 seat is unused.",
            asOfNow: true,
        });
    });

    it("falls back to the order id when the Shopify copy cannot name the other order", async () => {
        db.programParticipant.findUnique.mockResolvedValue({ status: "ACTIVE", shopifyOrderId: "1038" });
        (mirror.ordersByLegacyIds as jest.Mock).mockRejectedValue(new Error("mirror down"));
        const { reason } = await diagnose(row({ kind: "DUPLICATE_PAYMENT", programId: PROGRAM, personId: 41 }), order());
        expect(reason).toBe("Seat already paid on order 1038 for Ava; this order's 1 seat is unused.");
    });

    it("says a person comped or approved already holds the seat", async () => {
        db.programParticipant.findUnique.mockResolvedValue({ status: "ACTIVE", shopifyOrderId: null });
        const { reason } = await diagnose(row({ kind: "DUPLICATE_PAYMENT", programId: PROGRAM, personId: 41 }), order());
        expect(reason).toBe("Ava is already enrolled without a store payment (comped or approved); this order's 1 seat is unused.");
    });

    it("counts the order's seats, the used ones and the people waiting for unclaimed seats", async () => {
        (mirror.orderLines as jest.Mock).mockResolvedValue([{ variantId: "V1", quantity: 3, currentQuantity: 3 }]);
        db.programOrderSeat.findMany.mockResolvedValue([{ personId: 50 }]);
        db.programParticipant.count.mockResolvedValue(0);
        const o = order({ noteAttributes: [{ key: "CheckMeIn_Account_ID", value: "41" }] });
        expect(await diagnose(row({ kind: "UNCLAIMED_SEATS", programId: PROGRAM }), o)).toEqual({
            reason: "The order has 3 seats: 1 already used, 0 people still waiting to pay. 2 seats are left for nobody.",
            asOfNow: true,
        });
    });
});

describe("diagnose — too few seats", () => {
    it("counts the seats bought against the people still waiting to pay", async () => {
        db.programParticipant.count.mockResolvedValue(2);
        const o = order({ noteAttributes: [{ key: "CheckMeIn_Account_ID", value: "41,42" }] });
        expect(await diagnose(row({ kind: "AMOUNT_MISMATCH", programId: PROGRAM }), o)).toEqual({
            reason: "The order has 1 seat: 0 already used, 2 people still waiting to pay. There are not enough seats left for everyone waiting to pay.",
            asOfNow: true,
        });
    });
});

describe("diagnose — stored wording and fixed reasons", () => {
    it("shows evidence the raiser wrote as a sentence, as it was", async () => {
        const evidence = "the household paid twice in the store for the same year: a refund may be needed";
        expect(await diagnose(row({ kind: "DUPLICATE_MEMBERSHIP_PAYMENT", evidence }), order())).toEqual({ reason: evidence, asOfNow: false });
    });

    it("words a refund from the order's refunded amount now, labelled as of now", async () => {
        const o = order({ totalRefundedCents: 2500 });
        expect(await diagnose(row({ kind: "REFUND", evidence: "refunded=2500;disputes=0;cancelled=" }), o)).toEqual({
            reason: "Shopify shows $25.00 refunded on the order after it paid for this.",
            asOfNow: true,
        });
    });

    it("words a refund without an amount when the Shopify copy shows none, not as of now", async () => {
        expect(await diagnose(row({ kind: "REFUND", evidence: "refunded=0;disputes=1;cancelled=" }), null)).toEqual({
            reason: "Shopify shows a refund on the order after it paid for this.",
            asOfNow: false,
        });
    });

    it("says what the kind means when the order is gone", async () => {
        expect(await diagnose(row({ kind: "MIXED_HOUSEHOLDS", programId: PROGRAM }), null)).toEqual({
            reason: "The order names children from more than one household; one order pays for one household.",
            asOfNow: false,
        });
    });
});
