import prisma from "@/lib/prisma";
import { adjustProgramInventory } from "@/lib/shopify/stock";
import { isOrderReversed, raisePaymentException, recordReversal } from "@/lib/finance/reconcile/exceptions";
import { getsMemberPrice } from "@/lib/programs/memberPrice";
import { takeBackRestockedSeats } from "@/lib/finance/reconcile/reversals";
import { activateProgramEnrollment, priceMismatch, publicStockDelta } from "../activateEnrollment";

type Row = { personId: number; status: "PENDING" | "ACTIVE"; inventoryHeldAt: Date | null; shopifyOrderId?: string | null; claimedFullPriceCents?: number };
// The participant rows the guarded writes act on; findUnique serves a separate
// snapshot so a test can make a read go stale.
const mockRows = new Map<number, Row>();
const mockSnapshots = new Map<number, Row>();
const mockStock: number[] = [];
// People an earlier activation of the order seated: what peopleSpentBy reads back.
const mockSpent: { personId: number }[] = [];
// Seats written to ProgramOrderSeat on the activation's transaction.
const mockSeatWrites: { shopifyOrderId: string; programId: number; personId: number }[] = [];

jest.mock("@/lib/prisma", () => {
    type Filter = { status?: unknown; inventoryHeldAt?: unknown };
    const client = {
        $queryRawUnsafe: jest.fn(async () => []),
        program: { findUnique: jest.fn() },
        person: { findUnique: jest.fn(async () => ({ name: "Ava" })), findMany: jest.fn(async () => [{ householdId: 1 }]) },
        programOrderSeat: {
            findMany: jest.fn(async () => mockSpent),
            createMany: jest.fn(async ({ data }: { data: typeof mockSeatWrites }) => { mockSeatWrites.push(...data); return { count: data.length }; }),
        },
        programParticipant: {
            // The order check counts the named people still awaiting payment.
            count: jest.fn(async ({ where }: { where: { personId: { in: number[] } } }) =>
                [...mockRows.values()].filter((r) => r.status === "PENDING" && where.personId.in.includes(r.personId)).length),
            // surplusSeats asks for the named people who are active.
            findMany: jest.fn(async ({ where }: { where: { personId: { in: number[] } } }) =>
                [...mockRows.values()]
                    .filter((r) => r.status === "ACTIVE" && where.personId.in.includes(r.personId))
                    .map((r) => ({ personId: r.personId, shopifyOrderId: r.shopifyOrderId ?? null, claimedFullPriceCents: r.claimedFullPriceCents ?? null }))),
            findUnique: jest.fn(async ({ where }: { where: { programId_personId: { personId: number } } }) => {
                const id = where.programId_personId.personId;
                return mockSnapshots.get(id) ?? mockRows.get(id) ?? null;
            }),
            findFirst: jest.fn(async ({ where }: { where: { personId: number } }) => {
                const row = mockRows.get(where.personId);
                return row && { feeHelpRequest: row.inventoryHeldAt ? "OPEN" : "NONE", ...row };
            }),
            // The engine's compare-and-set: the row's key, and the step's filter first in AND.
            updateMany: jest.fn(async ({ where, data }: { where: { personId: number; AND: Filter[] }; data: Partial<Row> }) => {
                const row = mockRows.get(where.personId);
                const [filter] = where.AND;
                if (!row || row.status !== "PENDING") return { count: 0 };
                if ("inventoryHeldAt" in filter && (filter.inventoryHeldAt === null) !== (row.inventoryHeldAt === null)) return { count: 0 };
                Object.assign(row, { status: data.status, inventoryHeldAt: data.inventoryHeldAt, shopifyOrderId: data.shopifyOrderId });
                return { count: 1 };
            }),
        },
    };
    return { __esModule: true, default: client };
});

// Records each order's stock delta; the change runs on the mocked client as its transaction.
jest.mock("@/lib/shopify/stock", () => ({
    adjustProgramInventory: jest.fn(async (_p: unknown, delta: number) => { mockStock.push(delta); return true; }),
    changeProgramStockWith: jest.fn(async (_p: unknown, _r: string, change: (tx: unknown) => Promise<{ result: unknown; delta: number }>) => {
        const { result, delta } = await change(jest.requireMock("@/lib/prisma").default);
        if (delta !== 0) mockStock.push(delta);
        return { result, landed: true };
    }),
}));

jest.mock("@/lib/finance/reconcile/exceptions", () => ({
    isOrderReversed: jest.fn().mockResolvedValue(false),
    raisePaymentException: jest.fn(),
    recordReversal: jest.fn(),
}));

jest.mock("@/lib/programs/memberPrice", () => ({ getsMemberPrice: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/programs/checkoutSignature", () => ({ verifyCheckout: jest.fn(() => true) }));

jest.mock("@/lib/finance/reconcile/reversals", () => ({
    takeBackRestockedSeats: jest.fn().mockResolvedValue(0),
}));

const program = {
    id: 7,
    maxParticipants: 10,
    shopifyVariantId: "pub",
    claimantShopifyVariantId: "claim",
};

function seat(personId: number, held: boolean) {
    mockRows.set(personId, { personId, status: "PENDING", inventoryHeldAt: held ? new Date() : null });
}

describe("publicStockDelta", () => {
    it("leaves every filled seat exactly one unit out of public stock", () => {
        expect(publicStockDelta(1, 0)).toBe(1);  // held, paid public: the sale took a second unit
        expect(publicStockDelta(1, 1)).toBe(0);  // held, paid claimant: the hold already took it
        expect(publicStockDelta(0, 0)).toBe(0);  // unheld, paid public: the sale took it
        expect(publicStockDelta(0, 1)).toBe(-1); // unheld, paid claimant: nothing took it yet
    });
});

describe("activateProgramEnrollment public stock", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockRows.clear();
        mockSnapshots.clear();
        mockStock.length = 0;
        mockSpent.length = 0;
        mockSeatWrites.length = 0;
        (prisma.program.findUnique as jest.Mock).mockResolvedValue(program);
    });

    it("records the seat the order spent on each person it activates, and none on a redelivery", async () => {
        seat(1, false);
        seat(2, true);
        await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "9", lines: [{ variantId: "pub", quantity: 2 }] });
        expect(mockSeatWrites).toEqual([
            { shopifyOrderId: "9", programId: 7, personId: 1 },
            { shopifyOrderId: "9", programId: 7, personId: 2 },
        ]);
        mockSeatWrites.length = 0;
        await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "9", lines: [{ variantId: "pub", quantity: 2 }] });
        expect(mockSeatWrites).toEqual([]);
    });

    it("held seat paid on the public variant: releases the hold (+1)", async () => {
        seat(1, true);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "1", lines: [{ variantId: "pub", quantity: 1 }] });
        expect(res).toEqual({ activatedCount: 1, releasedHoldCount: 1, claimantSeatCount: 0 });
        expect(mockStock).toEqual([1]);
        expect(mockRows.get(1)).toMatchObject({ status: "ACTIVE", inventoryHeldAt: null });
    });

    it("held seat paid on the claimant variant: no stock change, the hold already took the seat", async () => {
        seat(1, true);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "1", lines: [{ variantId: "claim", quantity: 1 }] });
        expect(res).toEqual({ activatedCount: 1, releasedHoldCount: 1, claimantSeatCount: 1 });
        expect(mockStock).toEqual([]);
    });

    it("unheld seats paid on the claimant variant: take them out of public stock", async () => {
        seat(1, false);
        seat(2, false);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "1", lines: [{ variantId: "claim", quantity: 2 }] });
        expect(res.claimantSeatCount).toBe(2);
        expect(mockStock).toEqual([-2]);
    });

    it("unheld seat paid on the public variant: no stock change", async () => {
        seat(1, false);
        await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "1", lines: [{ variantId: "pub", quantity: 1 }] });
        expect(mockStock).toEqual([]);
    });

    it("a redelivery activates nobody and moves no stock", async () => {
        mockRows.set(1, { personId: 1, status: "ACTIVE", inventoryHeldAt: null, shopifyOrderId: "1" });
        mockSpent.push({ personId: 1 });
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "1", lines: [{ variantId: "claim", quantity: 1 }] });
        expect(res).toMatchObject({ activatedCount: 0, releasedHoldCount: 0, claimantSeatCount: 0 });
        expect(mockStock).toEqual([]);
        expect(raisePaymentException).not.toHaveBeenCalledWith("UNCLAIMED_SEATS", expect.anything());
        expect(raisePaymentException).not.toHaveBeenCalledWith("DUPLICATE_PAYMENT", expect.anything());
    });

    it("an uncapped program tracks no public stock to take a claimant seat from", async () => {
        (prisma.program.findUnique as jest.Mock).mockResolvedValue({ ...program, maxParticipants: null });
        seat(1, false);
        await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "1", lines: [{ variantId: "claim", quantity: 1 }] });
        expect(mockStock).toEqual([]);
    });

    // F4 (programs TLA+ model): a's hold is stamped after activation first looks at
    // the row. The release must be counted from the write that clears it.
    it("counts a hold stamped after any earlier read of the row", async () => {
        seat(1, true);
        mockSnapshots.set(1, { personId: 1, status: "PENDING", inventoryHeldAt: null }); // the stale read
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "1", lines: [{ variantId: "pub", quantity: 1 }] });
        expect(res.releasedHoldCount).toBe(1);
        expect(mockStock).toEqual([1]);
    });

    it("a reversed order activates nobody, raises each pending child CRITICAL and takes back the restocked seat", async () => {
        (isOrderReversed as jest.Mock).mockResolvedValueOnce(true);
        (prisma.programParticipant.findUnique as jest.Mock).mockResolvedValueOnce({ personId: 1 }).mockResolvedValueOnce({ personId: 2 }).mockResolvedValueOnce(null);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2, 3], shopifyOrderId: "9", lines: [{ variantId: "pub", quantity: 2 }] });
        expect(res).toEqual({ activatedCount: 0, releasedHoldCount: 0, claimantSeatCount: 0, reversed: true });
        expect(prisma.programParticipant.updateMany).not.toHaveBeenCalled();
        expect(raisePaymentException).toHaveBeenCalledTimes(2);
        expect(raisePaymentException).toHaveBeenCalledWith("REVERSED_BEFORE_ACTIVATION", { shopifyOrderId: "9", programId: 7, personId: 2, severity: "CRITICAL", reason: "The order was refunded, cancelled or disputed before the enrollment activated." });
        expect(takeBackRestockedSeats).toHaveBeenCalledWith("9", { id: 7, shopifyVariantId: "pub" });
        expect(recordReversal).toHaveBeenCalledWith("9", "REVERSED_BEFORE_ACTIVATION");
        expect(adjustProgramInventory).not.toHaveBeenCalled();
    });

    it("activates no more people than the order has unspent seats, and raises the rest for the Board", async () => {
        seat(1, false);
        seat(2, false);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 1 }] });
        expect(res).toMatchObject({ activatedCount: 1, refusedPersonIds: [2] });
        expect(mockRows.get(2)).toMatchObject({ status: "PENDING" });
        expect(raisePaymentException).toHaveBeenCalledWith("AMOUNT_MISMATCH", {
            shopifyOrderId: "5", programId: 7, personId: 2,
            reason: "The order has 1 seat: 1 already used, 1 person still waiting to pay. There are not enough seats left for everyone waiting to pay.",
        });
    });

    it("an order whose seat another activation already spent seats nobody", async () => {
        mockSpent.push({ personId: 9 });
        seat(1, false);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 1 }] });
        expect(res).toMatchObject({ activatedCount: 0, refusedPersonIds: [1] });
        expect(mockRows.get(1)).toMatchObject({ status: "PENDING" });
    });

    it("does not re-seat a person the order already paid for, who left and came back", async () => {
        mockSpent.push({ personId: 1 });
        seat(1, false);
        seat(2, false);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 2 }] });
        expect(res).toMatchObject({ activatedCount: 1, refusedPersonIds: [1] });
        expect(mockRows.get(1)).toMatchObject({ status: "PENDING" });
        expect(mockRows.get(2)).toMatchObject({ status: "ACTIVE" });
    });

    it("counts the order's current quantity, not the units an edit took off", async () => {
        seat(1, false);
        seat(2, false);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 2, currentQuantity: 1 }] });
        expect(res.activatedCount).toBe(1);
    });

    it("takes no claimant seat from public stock for a claimant line refunded to nothing", async () => {
        seat(1, false);
        const res = await activateProgramEnrollment({
            programId: 7,
            personIds: [1],
            shopifyOrderId: "5",
            lines: [{ variantId: "pub", quantity: 1, currentQuantity: 1 }, { variantId: "claim", quantity: 1, currentQuantity: 0 }],
        });
        expect(res).toEqual({ activatedCount: 1, releasedHoldCount: 0, claimantSeatCount: 0 });
        expect(mockStock).toEqual([]);
    });

    it("raises the seat it leaves unspent when someone it names was activated another way meanwhile", async () => {
        mockRows.set(1, { personId: 1, status: "ACTIVE", inventoryHeldAt: null, shopifyOrderId: null }); // approved by the Board
        seat(2, true);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 2 }] });
        expect(res.activatedCount).toBe(1);
        expect(raisePaymentException).toHaveBeenCalledWith("DUPLICATE_PAYMENT", {
            shopifyOrderId: "5", programId: 7, personId: 1,
            reason: "Ava is already enrolled without a store payment (comped or approved); this order's 1 seat is unused.",
        });
    });

    it("raises nothing when every seat it was paid for is filled", async () => {
        seat(1, false);
        seat(2, false);
        await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 2 }] });
        expect(raisePaymentException).not.toHaveBeenCalled();
    });
});

describe("a seat paid at a price other than the program's", () => {
    const priced = { ...program, nonOrgMemberPriceCents: 8000 };

    beforeEach(() => {
        jest.clearAllMocks();
        mockRows.clear();
        mockSnapshots.clear();
        mockStock.length = 0;
        mockSpent.length = 0;
        (prisma.program.findUnique as jest.Mock).mockResolvedValue(priced);
    });

    it("seats the family and raises the difference for the Board", async () => {
        seat(1, false);
        seat(2, false);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: [{ variantId: "claim", quantity: 2, unitPriceCents: 7500 }] });
        expect(res.activatedCount).toBe(2);
        expect(raisePaymentException).toHaveBeenCalledTimes(1);
        expect(raisePaymentException).toHaveBeenCalledWith("AMOUNT_MISMATCH", {
            shopifyOrderId: "5", programId: 7, personId: 1,
            evidence: expect.stringContaining("$75.00 per seat; the program's price is $80.00"),
            reason: expect.stringContaining("$75.00 per seat; the program's price is $80.00"),
        });
    });

    it("raises nothing when the order pays the program's price", async () => {
        seat(1, false);
        await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 1, unitPriceCents: 8000 }] });
        expect(raisePaymentException).not.toHaveBeenCalled();
    });

    it("raises no price mismatch when nobody was seated", async () => {
        mockRows.set(1, { personId: 1, status: "ACTIVE", inventoryHeldAt: null });
        await activateProgramEnrollment({ programId: 7, personIds: [1], shopifyOrderId: "5", lines: [{ variantId: "pub", quantity: 1, unitPriceCents: 7500 }] });
        expect(raisePaymentException).not.toHaveBeenCalledWith("AMOUNT_MISMATCH", expect.anything());
    });
});

describe("a place claimed before the program opened to everyone", () => {
    // Claimed at $50, with a $10 member code; the full price then rose to $70.
    const opened = { ...program, orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 7000 };
    const pay = (unitPriceCents: number, discountCents: number, personIds = [1]) => {
        const lines = [{ variantId: "pub", quantity: personIds.length, currentQuantity: personIds.length, unitPriceCents }];
        return activateProgramEnrollment({
            programId: 7, personIds, shopifyOrderId: "5", lines,
            order: { financialStatus: "PAID", cancelledAt: null, totalRefundedCents: 0, discountCents, legacyId: "5", checkoutSig: "sig", lines },
        });
    };
    const flagged = (text: string) => expect(raisePaymentException).toHaveBeenCalledWith("AMOUNT_MISMATCH", expect.objectContaining({ personId: 1, reason: expect.stringContaining(text) }));

    beforeEach(() => {
        jest.clearAllMocks();
        mockRows.clear();
        mockSnapshots.clear();
        mockStock.length = 0;
        mockSpent.length = 0;
        (prisma.program.findUnique as jest.Mock).mockResolvedValue(opened);
        (getsMemberPrice as jest.Mock).mockResolvedValue(false);
        for (const personId of [1, 2]) mockRows.set(personId, { personId, status: "PENDING", inventoryHeldAt: null, claimedFullPriceCents: 5000 });
    });

    it("is seated and raised when a code minted before the rise leaves it paying more", async () => {
        expect((await pay(7000, 1000)).activatedCount).toBe(1);
        flagged("Paid $60.00 for a place that owes $50.00");
    });

    it("is raised against the member price when the household gets that", async () => {
        (getsMemberPrice as jest.Mock).mockResolvedValue(true);
        await pay(7000, 2000);
        flagged("Paid $50.00 for a place that owes $40.00");
    });

    it("is raised when a code minted after the rise is used on a checkout opened at the old price", async () => {
        expect((await pay(5000, 2000)).activatedCount).toBe(1);
        flagged("Paid $30.00 for a place that owes $50.00");
    });

    it("owes the full price when the program opened below the price it was claimed at", async () => {
        (prisma.program.findUnique as jest.Mock).mockResolvedValue({ ...opened, orgMemberPriceCents: 3000, nonOrgMemberPriceCents: 4500 });
        await pay(4500, 0);
        expect(raisePaymentException).not.toHaveBeenCalled();
    });

    it("reads a discount larger than the seats' price as nothing paid", async () => {
        await pay(5000, 6000);
        flagged("Paid $0.00 for a place that owes $50.00");
    });

    it("adds up every place in the order", async () => {
        await pay(7000, 2000, [1, 2]);
        flagged("Paid $120.00 for 2 places that owe $100.00");
    });

    it.each([
        ["a code minted after the rise", 7000, 2000],
        ["a checkout opened at the old price", 5000, 0],
    ])("raises nothing for %s", async (_label, unitPriceCents, discountCents) => {
        await pay(unitPriceCents, discountCents);
        expect(raisePaymentException).not.toHaveBeenCalled();
    });
});

describe("priceMismatch", () => {
    const p = { shopifyVariantId: "pub", claimantShopifyVariantId: "claim", nonOrgMemberPriceCents: 8000 };

    it("ignores lines that are not this program's seats, and lines with no known price", () => {
        expect(priceMismatch(p, [{ variantId: "merch", quantity: 1, unitPriceCents: 100 }, { variantId: "pub", quantity: 1 }])).toBeNull();
    });

    it("is null when the program has no full price", () => {
        expect(priceMismatch({ ...p, nonOrgMemberPriceCents: null }, [{ variantId: "pub", quantity: 1, unitPriceCents: 7500 }])).toBeNull();
    });
});

describe("activateProgramEnrollment judges the order under the lock", () => {
    const paidOrder = (quantity: number) => ({
        financialStatus: "PAID", cancelledAt: null, totalRefundedCents: 0, discountCents: 0, legacyId: "5", checkoutSig: "sig",
        lines: [{ variantId: "pub", quantity, currentQuantity: quantity }],
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockRows.clear();
        mockSnapshots.clear();
        mockStock.length = 0;
        mockSpent.length = 0;
        (prisma.program.findUnique as jest.Mock).mockResolvedValue(program);
    });

    it("seats nobody when a re-claim leaves the order short, and raises everyone waiting", async () => {
        // The caller judged one seat for one waiting person; the other re-claimed before the lock.
        seat(1, false);
        seat(2, false);
        const order = paidOrder(1);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: order.lines, order });
        expect(res).toMatchObject({ activatedCount: 0, refusedPersonIds: [1, 2] });
        expect(mockRows.get(1)?.status).toBe("PENDING");
        expect(mockRows.get(2)?.status).toBe("PENDING");
        expect(raisePaymentException).toHaveBeenCalledTimes(2);
        for (const personId of [1, 2]) {
            expect(raisePaymentException).toHaveBeenCalledWith("AMOUNT_MISMATCH", expect.objectContaining({ shopifyOrderId: "5", programId: 7, personId, reason: expect.stringContaining("not enough seats") }));
        }
        expect(mockStock).toEqual([]);
    });

    it("seats everyone when the order covers them all", async () => {
        seat(1, false);
        seat(2, false);
        const order = paidOrder(2);
        const res = await activateProgramEnrollment({ programId: 7, personIds: [1, 2], shopifyOrderId: "5", lines: order.lines, order });
        expect(res).toEqual({ activatedCount: 2, releasedHoldCount: 0, claimantSeatCount: 0 });
        expect(raisePaymentException).not.toHaveBeenCalled();
    });
});
