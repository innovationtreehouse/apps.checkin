/**
 * @jest-environment node
 */
/**
 * Matrix test for the Shopify reconciler (lib/finance/reconcile/). Real app DB,
 * mocked `shopify_read` mirror (fixtures) — so every taxonomy row is exercised
 * against real membership/program state without needing a second Postgres. Each
 * assertion also re-runs to prove idempotency (no double activation, no duplicate
 * PaymentException).
 */
import prisma from "@/lib/prisma";
import { snapshotBoardSettings } from "@/test-helpers/boardSettings";
import { runReconcile } from "@/lib/finance/reconcile";
import { raiseReversalByOrderId, returnTestOrderStock } from "@/lib/finance/reconcile/reversals";
import { recordPaymentException } from "@/lib/finance/reconcile/exceptions";
import { enqueueBoardPaymentException } from "@/lib/membership/boardAlerts";
import { refundableApplication } from "@/lib/membership/lifecycle";
import { activateByProcessId } from "@/lib/membership/payment";
import { boughtOutsideApp } from "@/lib/finance/reconcile/program";
import { MEMBERSHIP_BOUGHT_OUTSIDE_APP } from "@/lib/finance/reconcile/rules/membership";
import { explain, type Cause } from "@/lib/finance/reconcile/reasons";
import { orderEntitlesEnrollment, type EntitlementOrder } from "@/lib/programs/orderEntitlement";
import { activateProgramEnrollment } from "@/lib/programs/activateEnrollment";
import { systemActor } from "@/lib/auditActor";
import { signCheckout } from "@/lib/programs/checkoutSignature";
import type { IncomeMirrorLineRow, MirrorOrder } from "@/lib/shopifyRead/client";

jest.mock("@/lib/membership/boardAlerts", () => {
    const actual = jest.requireActual("@/lib/membership/boardAlerts");
    return { ...actual, enqueueBoardPaymentException: jest.fn(actual.enqueueBoardPaymentException) };
});
const notifyBoard = enqueueBoardPaymentException as jest.Mock;

jest.mock("@/lib/email", () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));

// Mocked mirror — each test sets what the read helpers return. Only the DB-backed
// reads are stubbed; orderAttr stays REAL (it's a pure parse of the mirrored
// note_attributes, and the tests should exercise the real thing).
jest.mock("@/lib/shopifyRead/client", () => ({
    ...jest.requireActual("@/lib/shopifyRead/client"),
    isConfigured: () => true,
    ordersSyncedAfter: jest.fn(async () => [] as MirrorOrder[]),
    mirrorNow: jest.fn(async () => new Date()),
    ordersByLegacyIds: jest.fn(async () => [] as MirrorOrder[]),
    orderDisputeCounts: jest.fn(async () => new Map<string, number>()),
    // Each test starts with the membership variant on the order (see beforeEach).
    orderLineVariantIds: jest.fn(),
    orderLines: jest.fn(async () => [] as { variantId: string; quantity: number; currentQuantity: number }[]),
    // Default [] = no mirrored line evidence, so the under-seated check judges nothing.
    incomeOrderLines: jest.fn(async () => [] as IncomeMirrorLineRow[]),
}));
import * as mirror from "@/lib/shopifyRead/client";
jest.mock("@/lib/shopify/stock", () => ({
    ...jest.requireActual("@/lib/shopify/stock"),
    adjustProgramInventory: jest.fn(async () => true),
    changeProgramStockWith: jest.fn((...a: unknown[]) => jest.requireActual('@/test-helpers/stockWith').forwardStockWith(...a)),
}));
import { adjustProgramInventory } from "@/lib/shopify/stock";
import { fixtureClient } from "@/lib/dev/fixtureClient";

import { TEST_MEMBERSHIP_YEAR } from "@/test-helpers/membershipYear";
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from "@/test-helpers/membershipCleanup";
import { fixtureProgramName } from '@/test-helpers/programName';
import { spendFixtureSeat } from '@/test-helpers/programOrderSeat';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from "@/test-helpers/householdLead";
const TAG = "reconcile-matrix-test";
// A membership variant id the board has configured; the mirror copies it onto order lines.
const MEMBERSHIP_VARIANT = "variant-normal-1";
const MEMBERSHIP_YEAR = 2042;
const ordersSyncedAfter = mirror.ordersSyncedAfter as jest.Mock;
const ordersByLegacyIds = mirror.ordersByLegacyIds as jest.Mock;
const orderDisputeCounts = mirror.orderDisputeCounts as jest.Mock;
const orderLineVariantIds = mirror.orderLineVariantIds as jest.Mock;
const orderLines = mirror.orderLines as jest.Mock;
const incomeOrderLines = mirror.incomeOrderLines as jest.Mock;
const adjustInventory = adjustProgramInventory as jest.Mock;

function order(overrides: Partial<MirrorOrder> & { legacyId: string }): MirrorOrder {
    return {
        orderGid: `gid://shopify/Order/${overrides.legacyId}`,
        name: null,
        customerEmail: null,
        financialStatus: "PAID",
        totalCents: 5000,
        subtotalCents: 5000,
        totalRefundedCents: 0,
        discountCents: 0,
        discountCodes: [],
        cancelledAt: null,
        processedAt: null,
        updatedAt: new Date(),
        lastSyncedAt: new Date(),
        // Default null = an order with no cart attributes, i.e. the email-fallback path.
        // Tests of the preferred path pass noteAttributes explicitly.
        noteAttributes: null,
        ...overrides,
    };
}

/** Cart attributes as the mirror stores them. */
const attrs = (o: Record<string, string>) => Object.entries(o).map(([key, value]) => ({ key, value }));

process.env.NEXTAUTH_SECRET ||= "integration-test-nextauth-secret";

/** Program cart attributes, signed as the program page's checkout signs them for the first person's household. */
async function signedAttrs(programId: number, ids: string) {
    const personIds = ids.split(",").map(Number);
    const { householdId } = await prisma.person.findUniqueOrThrow({ where: { id: personIds[0] }, select: { householdId: true } });
    return attrs({ Program_ID: String(programId), CheckMeIn_Account_ID: ids, CheckMeIn_Checkout_Sig: signCheckout(programId, personIds, householdId) });
}

/** A household whose lead has `email`, an OrgMembership, and one process. */
async function makeApplicant(opts: {
    email: string;
    status: "PENDING_PAYMENT" | "PENDING_BG_CLEARANCE" | "PENDING_BG_REVIEW" | "ACTIVE" | "BLOCKED" | "ARCHIVED";
    household?: "NONE" | "DENIED";
    bgCleared?: boolean;
    isVolunteerFamily?: boolean;
    shopifyOrderId?: string;
    paid?: boolean;
}): Promise<{ householdId: number; processId: number; membershipId: number }> {
    const hh = await prisma.household.create({ data: { name: `HH ${TAG} ${opts.email}` } });
    await fixtureClient.person.create({
        data: { email: opts.email, name: `Lead ${opts.email}`, isHouseholdLead: true, householdId: hh.id },
    });
    const m = await fixtureClient.orgMembership.create({
        data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: opts.household ?? (opts.status === "ACTIVE" ? "ACTIVE" : "NONE"), isVolunteerFamily: !!opts.isVolunteerFamily },
    });
    const proc = await prisma.orgMembershipProcess.create({
        data: {
            orgMembershipId: m.id,
            kind: "INITIAL",
            membershipYear: TEST_MEMBERSHIP_YEAR,
            status: opts.status,
            contractSignedAt: new Date(),
            bgClearedAt: opts.bgCleared ? new Date() : null,
            shopifyOrderId: opts.shopifyOrderId ?? null,
            paidAt: opts.paid ? new Date() : null,
        },
    });
    return { householdId: hh.id, processId: proc.id, membershipId: m.id };
}

// The board-configured volunteer-rate coupon (BoardSettings.volunteerFamilyDiscountCode).
// Distinct from the "VOLUNTEER50" promo-style code other cases use, which must stay
// unregistered-as-volunteer so they exercise the codes-are-Shopify's-business path.
const VOLUNTEER_CODE = "VOLFAM";

/**
 * A household with one lead Person enrolled in one Program, mirroring the shape
 * `unentitledMemberCodeUse` needs: a Program with dates (so `programCoverageDate`
 * yields a real through-date), a Household, and a ProgramParticipant at the given
 * status. `membership` seeds an OrgMembership at that status — REVOKED is the
 * deactivated household (beforeAll pins `orgMembershipYearBoundary` to null, so
 * an ACTIVE one covers any date).
 */
async function makeProgramEnrollment(opts: {
    email: string;
    status: "PENDING" | "ACTIVE";
    membership?: "ACTIVE" | "REVOKED";
    shopifyOrderId?: string;
}): Promise<{ householdId: number; personId: number; programId: number; variantId: string }> {
    const hh = await prisma.household.create({ data: { name: `HH ${TAG} ${opts.email}` } });
    const person = await fixtureClient.person.create({
        data: { email: opts.email, name: `Lead ${opts.email}`, isHouseholdLead: true, householdId: hh.id },
    });
    if (opts.membership) {
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: opts.membership } });
    }
    const variantId = `variant-prg-${opts.email}`;
    const leader = await fixtureClient.person.create({ data: { name: `Leader ${opts.email}`, isHouseholdLead: true, household: { create: { name: `HH ${TAG} leader ${opts.email}` } } } });
    const program = await prisma.program.create({
        data: { leadMentorId: leader.id, appliesToYear: 2026, ...fixtureProgramName(`Program ${TAG} ${opts.email}`), startAt: new Date("2026-06-01"), endAt: new Date("2026-08-01"), shopifyVariantId: variantId },
    });
    await fixtureClient.programParticipant.create({
        data: { programId: program.id, personId: person.id, status: opts.status, shopifyOrderId: opts.shopifyOrderId ?? null },
    });
    if (opts.shopifyOrderId) await spendFixtureSeat(program.id, person.id, opts.shopifyOrderId);
    return { householdId: hh.id, personId: person.id, programId: program.id, variantId };
}

let restoreBoardSettings: () => Promise<void> = async () => {};

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    await prisma.boardSettings.upsert({
        where: { id: 1 },
        create: { id: 1, standardMembershipFeeCents: 5000, volunteerMembershipFeeCents: 2000, volunteerFamilyDiscountCode: VOLUNTEER_CODE, orgMembershipYearBoundary: null },
        update: { standardMembershipFeeCents: 5000, volunteerMembershipFeeCents: 2000, volunteerFamilyDiscountCode: VOLUNTEER_CODE, orgMembershipYearBoundary: null, shopifyReconcileCursorAt: null, shopifyReconcileCursorGid: null },
    });
    await prisma.membershipYearVariant.create({ data: { membershipYear: MEMBERSHIP_YEAR, shopifyVariantId: MEMBERSHIP_VARIANT } });
});

beforeEach(() => {
    orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
});

afterEach(async () => {
    ordersSyncedAfter.mockResolvedValue([]);
    ordersByLegacyIds.mockResolvedValue([]);
    orderDisputeCounts.mockResolvedValue(new Map());
    orderLines.mockResolvedValue([]);
    incomeOrderLines.mockResolvedValue([]);
    adjustInventory.mockClear();
    // Reset cursor so each test scans its own fixtures from scratch.
    await prisma.boardSettings.update({
        where: { id: 1 },
        data: { shopifyReconcileCursorAt: null, shopifyReconcileCursorGid: null, shopifyReconcileLeaseUntil: null, shopifyReconcileLeaseToken: null },
    });
});

afterAll(async () => {
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = hhs.map((h) => h.id);
    if (ids.length) {
        const procs = await prisma.orgMembershipProcess.findMany({ where: { orgMembership: { householdId: { in: ids } } }, select: { id: true } });
        await prisma.paymentException.deleteMany({ where: { processId: { in: procs.map((p) => p.id) } } });
        await prisma.auditLog.deleteMany({ where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: procs.map((p) => p.id) } } });
        await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: { in: ids } } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    }

    const programs = await prisma.program.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const programIds = programs.map((p) => p.id);
    if (programIds.length) {
        await prisma.paymentException.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.auditLog.deleteMany({ where: { actorSystem: { in: ["webhook:shopify-refund", "webhook:shopify-order"] }, secondaryAffectedEntity: { in: programIds } } });
        await prisma.refundRestockSettlement.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.testOrderStockReturn.deleteMany({ where: { programId: { in: programIds } } });
        await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.program.deleteMany({ where: { id: { in: programIds } } });
    }

    if (ids.length) {
        await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }
    await prisma.paymentException.deleteMany({ where: { shopifyOrderId: { startsWith: `${TAG}-` } } });
    await prisma.orderReversal.deleteMany({ where: { shopifyOrderId: { startsWith: `${TAG}-` } } });
    await prisma.refundRestock.deleteMany({ where: { orderLegacyId: { startsWith: `${TAG}-` } } });
    await restoreBoardSettings();
    await prisma.membershipYearVariant.deleteMany({ where: { membershipYear: MEMBERSHIP_YEAR } });
});

describe("forward recovery", () => {
    it("recovers a missed payment, advancing PENDING_PAYMENT past the paid checkpoint", async () => {
        const email = `recover-${TAG}@ex.com`;
        const oid = `${TAG}-100`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email, totalCents: 5000 })]);

        const r1 = await runReconcile();
        expect(r1.configured).toBe(true);
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("ACTIVE");
        expect(proc?.paidAt).toBeTruthy();
        expect(proc?.shopifyOrderId).toBe(oid);
        // No exception for a clean recovery.
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(0);

        // Idempotent: second run does nothing new (order now recorded on the process).
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(0);
    });

    it("recovers a missed paid-while-blocked webhook: records the payment and raises PAID_WHILE_BLOCKED", async () => {
        const oid = `${TAG}-blocked`;
        const { processId } = await makeApplicant({ email: `blocked-${TAG}@ex.com`, status: "BLOCKED" });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) })]);

        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("BLOCKED");
        expect(proc?.shopifyOrderId).toBe(oid);
        expect(await prisma.paymentException.count({ where: { kind: "PAID_WHILE_BLOCKED", shopifyOrderId: oid, processId } })).toBe(1);
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { shopifyOrderId: oid } })).toBe(1);
    });

    it.each([
        ["a closed application", "ARCHIVED", false, "UNMATCHED_ORDER"],
        ["a second order on an already-paid application", "ACTIVE", true, "DUPLICATE_MEMBERSHIP_PAYMENT"],
    ] as const)("raises a paid order on %s instead of ignoring it", async (_label, status, paid, kind) => {
        const oid = `${TAG}-nothing-due-${status}`;
        const { processId } = await makeApplicant({ email: `nothing-due-${status}-${TAG}@ex.com`, status, paid, shopifyOrderId: paid ? `${TAG}-first` : undefined });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) })]);

        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe(status);
        expect(await prisma.paymentException.count({ where: { kind, shopifyOrderId: oid, processId } })).toBe(1);
    });

    it("never activates a DENIED household: nothing changes", async () => {
        const oid = `${TAG}-denied`;
        const { processId, membershipId } = await makeApplicant({ email: `denied-${TAG}@ex.com`, status: "PENDING_PAYMENT", household: "DENIED", bgCleared: true });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) })]);

        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("PENDING_PAYMENT");
        expect(proc?.paidAt).toBeNull();
        expect((await prisma.orgMembership.findUnique({ where: { id: membershipId } }))?.status).toBe("DENIED");
    });

    it("raises a paid order on a paid application of a DENIED household as DENIED activity, not UNMATCHED_ORDER", async () => {
        const oid = `${TAG}-denied-paid`;
        const { processId } = await makeApplicant({ email: `denied-paid-${TAG}@ex.com`, status: "ACTIVE", household: "DENIED", paid: true, shopifyOrderId: `${TAG}-denied-first` });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) })]);

        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "DENIED_HOUSEHOLD_ACTIVITY", processId, severity: "CRITICAL" } })).toBe(1);
        expect(await prisma.paymentException.count({ where: { kind: "UNMATCHED_ORDER", shopifyOrderId: oid } })).toBe(0);
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(1);
    });

    it("keeps a resolved DENIED activity row resolved when the same order is scanned again", async () => {
        const oid = `${TAG}-denied-resolved`;
        const { processId } = await makeApplicant({ email: `denied-resolved-${TAG}@ex.com`, status: "ACTIVE", household: "DENIED", paid: true, shopifyOrderId: `${TAG}-denied-resolved-first` });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        const scanned = order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) });
        ordersSyncedAfter.mockResolvedValue([scanned]);
        await runReconcile();
        const raised = await prisma.paymentException.findFirstOrThrow({ where: { kind: "DENIED_HOUSEHOLD_ACTIVITY", processId } });
        expect(raised.shopifyOrderId).toBe(oid);
        await prisma.paymentException.update({ where: { id: raised.id }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionNote: "Board: refunded by hand" } });

        notifyBoard.mockClear();
        ordersSyncedAfter.mockResolvedValue([{ ...scanned, updatedAt: new Date(), lastSyncedAt: new Date() }]);
        await runReconcile();
        expect(notifyBoard).not.toHaveBeenCalledWith(expect.anything(), "DENIED_HOUSEHOLD_ACTIVITY", expect.anything(), raised.id);
        const after = await prisma.paymentException.findUniqueOrThrow({ where: { id: raised.id } });
        expect(after.status).toBe("RESOLVED");
        expect(after.resolutionNote).toBe("Board: refunded by hand");
        expect(await prisma.paymentException.count({ where: { kind: "DENIED_HOUSEHOLD_ACTIVITY", processId } })).toBe(1);
    });

    it("raises one DENIED activity row per order on the same application", async () => {
        const { processId } = await makeApplicant({ email: `denied-two-${TAG}@ex.com`, status: "ACTIVE", household: "DENIED", paid: true, shopifyOrderId: `${TAG}-denied-two-first` });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        const ids = [`${TAG}-denied-two-a`, `${TAG}-denied-two-b`];
        ordersSyncedAfter.mockResolvedValue(ids.map((legacyId) => order({ legacyId, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) })));

        await runReconcile();
        const rows = await prisma.paymentException.findMany({ where: { kind: "DENIED_HOUSEHOLD_ACTIVITY", processId }, select: { shopifyOrderId: true } });
        expect(rows.map((r) => r.shopifyOrderId).sort()).toEqual([...ids].sort());
    });

    it("finds the Board's recorded refund of an order by its JSON audit row on this process only", async () => {
        const oid = `${TAG}-refund-recorded`;
        const refundedOrder = { legacyId: oid, financialStatus: "REFUNDED", totalRefundedCents: 5000 };
        // Paid with oid, Board recorded the refund, paid again: the process is back awaiting with oid gone from it.
        const recorded = await makeApplicant({ email: `refund-recorded-${TAG}@ex.com`, status: "PENDING_PAYMENT" });
        const other = await makeApplicant({ email: `refund-other-${TAG}@ex.com`, status: "PENDING_PAYMENT" });
        await prisma.auditLog.create({
            data: {
                ...systemActor("system:dev-seed"),
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: recorded.processId,
                oldData: { status: "PENDING_BG_CLEARANCE", shopifyOrderId: oid },
                newData: { status: "PENDING_PAYMENT", paidAt: null, refundRecorded: true },
            },
        });
        ordersSyncedAfter.mockResolvedValue([
            order({ ...refundedOrder, noteAttributes: attrs({ Membership_Process_ID: String(recorded.processId) }) }),
        ]);
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { processId: recorded.processId } })).toBe(0);

        // The same order id attributed to another process is not covered by that row.
        ordersSyncedAfter.mockResolvedValue([
            order({ ...refundedOrder, noteAttributes: attrs({ Membership_Process_ID: String(other.processId) }) }),
        ]);
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "REVERSED_BEFORE_ACTIVATION", processId: other.processId } })).toBe(1);
    });

    // An order whose pass throws becomes a CHECK_FAILED exception (the sweep goes on) and is
    // counted: the cron ledger reads `failed`, so a pass that recovered nothing is not a green run.
    it("counts an order whose forward pass throws", async () => {
        const email = `boom-${TAG}@ex.com`;
        await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: `${TAG}-boom`, customerEmail: email })]);
        orderLineVariantIds.mockRejectedValue(new Error("mirror read failed"));

        const logged = jest.spyOn(console, "error").mockImplementation(() => {});
        try {
            const r = await runReconcile();
            expect(r.ordersScanned).toBe(1);
            expect(r.failed).toBe(1);
            expect(logged).toHaveBeenCalled();
            expect(await prisma.paymentException.count({ where: { kind: "CHECK_FAILED", shopifyOrderId: `${TAG}-boom` } })).toBe(1);
        } finally {
            logged.mockRestore();
            await prisma.paymentException.deleteMany({ where: { kind: "CHECK_FAILED", shopifyOrderId: `${TAG}-boom` } });
        }
    });

    it("holds at PENDING_BG_CLEARANCE when bg not cleared", async () => {
        const email = `hold-${TAG}@ex.com`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: false });
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: `${TAG}-101`, customerEmail: email })]);
        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("PENDING_BG_CLEARANCE");
        expect(proc?.paidAt).toBeTruthy();
    });

    it("the forward pass recovers an order carrying the membership item whatever it totals", async () => {
        const email = `short-${TAG}@ex.com`;
        const oid = `${TAG}-102`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email, totalCents: 1000 })]);
        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(0);
    });

    it("recovers a couponed order below the gross membership fee (variant match), no AMOUNT_MISMATCH", async () => {
        // The volunteer rate / promos are Shopify coupons, so a valid order's
        // total is below the gross membership fee. It carries a known membership variant line → recover.
        const email = `coupon-${TAG}@ex.com`;
        const oid = `${TAG}-120`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        ordersSyncedAfter.mockResolvedValue([
            order({ legacyId: oid, customerEmail: email, totalCents: 2000, discountCents: 3000, discountCodes: ["VOLUNTEER50"] }),
        ]);
        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("ACTIVE");
        expect(proc?.shopifyOrderId).toBe(oid);
        expect(await prisma.paymentException.count({ where: { kind: "AMOUNT_MISMATCH", processId } })).toBe(0);
    });

    it("raises DISCOUNT_UNAUTHORIZED and still activates when a NON-volunteer family used the volunteer code", async () => {
        // Variant gate passes (real membership product), amounts
        // are Shopify's business — but the family isn't entitled to the volunteer rate.
        const email = `volcode-${TAG}@ex.com`;
        const oid = `${TAG}-123`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true, isVolunteerFamily: false });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        ordersSyncedAfter.mockResolvedValue([
            // Lowercase on the order — Shopify codes are case-insensitive.
            order({ legacyId: oid, customerEmail: email, totalCents: 2000, discountCents: 3000, discountCodes: ["volfam"] }),
        ]);
        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("ACTIVE");
        expect(proc?.shopifyOrderId).toBe(oid);
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(1);

        // Idempotent: a second run does not duplicate the exception.
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(1);
    });

    it("activates a volunteer family using the volunteer code, no exception", async () => {
        const email = `volok-${TAG}@ex.com`;
        const oid = `${TAG}-124`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true, isVolunteerFamily: true });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        ordersSyncedAfter.mockResolvedValue([
            order({ legacyId: oid, customerEmail: email, totalCents: 2000, discountCents: 3000, discountCodes: [VOLUNTEER_CODE] }),
        ]);
        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(0);
    });

    it("stamps the year of the variant's row, whatever the live year is", async () => {
        const email = `yearrow-${TAG}@ex.com`;
        const oid = `${TAG}-130`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        await prisma.membershipYearVariant.create({ data: { membershipYear: 2031, shopifyVariantId: `${TAG}-v2031` } });
        orderLineVariantIds.mockResolvedValue([`${TAG}-v2031`]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email })]);
        try {
            await runReconcile();
        } finally {
            await prisma.membershipYearVariant.delete({ where: { membershipYear: 2031 } });
        }
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: processId } })).toMatchObject({ status: "ACTIVE", appliesToYear: 2031 });
    });

    it("raises NO_ITEM when a variant-mirrored order contains no membership product", async () => {
        const email = `noitem-${TAG}@ex.com`;
        const oid = `${TAG}-121`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        // Order lines are mirrored, but none is a membership variant (e.g. a t-shirt).
        orderLineVariantIds.mockResolvedValue(["variant-tshirt-99"]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email, totalCents: 5000 })]);
        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("PENDING_PAYMENT");
        expect(await prisma.paymentException.findFirst({ where: { kind: "NO_ITEM", shopifyOrderId: oid } })).toBeTruthy();
    });

    it("raises NO_ITEM and does not activate an order of only custom or deleted products that covers the fee", async () => {
        const email = `customonly-${TAG}@ex.com`;
        const oid = `${TAG}-122`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        // Custom and deleted-product lines carry no variant id, so none is mirrored.
        orderLineVariantIds.mockResolvedValue([]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email, totalCents: 5000 })]);
        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("PENDING_PAYMENT");
        expect(proc?.paidAt).toBeNull();
        expect(await prisma.paymentException.findMany({ where: { processId }, select: { kind: true, shopifyOrderId: true } })).toEqual([{ kind: "NO_ITEM", shopifyOrderId: oid }]);
    });

    it("prefers the Membership_Process_ID cart attribute over the email heuristic", async () => {
        const email = `attr-${TAG}@ex.com`;
        const oid = `${TAG}-110`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        // No customer email on the order at all — the attribute alone must carry it.
        ordersSyncedAfter.mockResolvedValue([
            order({ legacyId: oid, customerEmail: null, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) }),
        ]);
        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("ACTIVE");
        expect(proc?.shopifyOrderId).toBe(oid);
    });

    it("attribute disambiguates what email alone could not (two pending processes)", async () => {
        const email = `attrambig-${TAG}@ex.com`;
        const oid = `${TAG}-111`;
        const a = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        const second = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: a.membershipId, kind: "RENEWAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() },
        });
        // Email-only would raise UNMATCHED_ORDER here; the attribute names the process.
        ordersSyncedAfter.mockResolvedValue([
            order({ legacyId: oid, customerEmail: email, noteAttributes: attrs({ Membership_Process_ID: String(second.id) }) }),
        ]);
        await runReconcile();
        expect(await prisma.paymentException.findFirst({ where: { kind: "UNMATCHED_ORDER", shopifyOrderId: oid } })).toBeNull();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: second.id } }))?.status).toBe("ACTIVE");
        // The sibling is untouched — the money was credited to exactly one process.
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: a.processId } }))?.status).toBe("PENDING_PAYMENT");
    });

    it("raises UNMATCHED_ORDER when the attribute names a process that does not exist", async () => {
        const oid = `${TAG}-112`;
        ordersSyncedAfter.mockResolvedValue([
            order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: "99999999" }) }),
        ]);
        await runReconcile();
        expect(await prisma.paymentException.findFirst({ where: { kind: "UNMATCHED_ORDER", shopifyOrderId: oid } })).toBeTruthy();
    });

    it("raises UNMATCHED_ORDER when the family has more than one pending process", async () => {
        const email = `ambig-${TAG}@ex.com`;
        const oid = `${TAG}-103`;
        const a = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        // A second PENDING_PAYMENT process on the SAME membership (email is @unique, so
        // ambiguity comes from two live processes for one family, not two households).
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: a.membershipId, kind: "RENEWAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() },
        });
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email })]);
        await runReconcile();
        expect(await prisma.paymentException.findFirst({ where: { kind: "UNMATCHED_ORDER", shopifyOrderId: oid } })).toBeTruthy();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: a.processId } });
        expect(proc?.status).toBe("PENDING_PAYMENT");
    });

    it("ignores a paid order from an email with no pending membership (normal purchase)", async () => {
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: `${TAG}-104`, customerEmail: `nobody-${TAG}@ex.com` })]);
        const before = await prisma.paymentException.count();
        await runReconcile();
        expect(await prisma.paymentException.count()).toBe(before);
    });

    it("raises REVERSED_BEFORE_ACTIVATION for a refunded order matching a pending process", async () => {
        const email = `prerev-${TAG}@ex.com`;
        const oid = `${TAG}-105`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email, financialStatus: "REFUNDED", totalRefundedCents: 5000 })]);
        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("PENDING_PAYMENT");
        expect(await prisma.paymentException.findFirst({ where: { kind: "REVERSED_BEFORE_ACTIVATION", shopifyOrderId: oid } })).toBeTruthy();
    });
});

describe("reversal detection", () => {
    const membershipLine = (orderGid: string, currentQuantity = 1): IncomeMirrorLineRow =>
        ({ orderGid, variantId: MEMBERSHIP_VARIANT, title: null, sku: null, quantity: 1, currentQuantity, priceCents: 5000, discountCents: 0 });

    // Each activated order still carries its membership line unless a test edits it away.
    beforeEach(() => {
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT]);
        incomeOrderLines.mockImplementation(async (gids: string[]) => gids.map((g) => membershipLine(g)));
    });

    it("does not flag an activated order carrying the membership item that totals under the fee", async () => {
        const oid = `${TAG}-205`;
        const { processId } = await makeApplicant({ email: `revunder-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, totalCents: 1000, subtotalCents: 1000 })]);
        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(0);
    });

    it.each<[string, string, (gid: string) => IncomeMirrorLineRow[]]>([
        ["removed from the order", "206-removed", () => []],
        ["edited down to zero", "206-zero", (gid) => [membershipLine(gid, 0)]],
    ])("raises AMOUNT_MISMATCH, leaving the membership ACTIVE, when the membership line was %s after activation", async (_label, suffix, lines) => {
        const oid = `${TAG}-${suffix}`;
        const { processId } = await makeApplicant({ email: `revdrop-${oid}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        const o = order({ legacyId: oid });
        ordersByLegacyIds.mockResolvedValue([o]);
        incomeOrderLines.mockResolvedValue(lines(o.orderGid));

        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.findMany({ where: { processId }, select: { kind: true } })).toEqual([{ kind: "AMOUNT_MISMATCH" }]);

        await runReconcile();
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(1);
    });

    it("does not judge an activated order the mirror never showed a membership line on", async () => {
        const oid = `${TAG}-207`;
        const { processId } = await makeApplicant({ email: `revnolines-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, totalCents: 1000, subtotalCents: 1000 })]);
        orderLineVariantIds.mockResolvedValue([]);
        incomeOrderLines.mockResolvedValue([]);
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(0);
    });

    it("raises only REFUND for a refunded order whose membership line is gone", async () => {
        const oid = `${TAG}-208`;
        const { processId } = await makeApplicant({ email: `revrefdrop-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, financialStatus: "REFUNDED", totalRefundedCents: 5000 })]);
        incomeOrderLines.mockResolvedValue([membershipLine(`gid://shopify/Order/${oid}`, 0)]);
        await runReconcile();
        expect(await prisma.paymentException.findMany({ where: { processId }, select: { kind: true } })).toEqual([{ kind: "REFUND" }]);
    });

    it("raises REFUND for a refunded order on an ACTIVE membership, leaving it ACTIVE", async () => {
        const oid = `${TAG}-200`;
        const { processId } = await makeApplicant({ email: `ref-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, financialStatus: "REFUNDED", totalRefundedCents: 5000 })]);

        await runReconcile();
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe("ACTIVE"); // never auto-reverted
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", processId } })).toBe(1);

        // Idempotent: a second run does not duplicate the exception.
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", processId } })).toBe(1);
    });

    it("raises CHARGEBACK (critical) when a dispute balance-txn exists", async () => {
        const oid = `${TAG}-201`;
        const { processId } = await makeApplicant({ email: `cb-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        const o = order({ legacyId: oid, financialStatus: "PAID" });
        ordersByLegacyIds.mockResolvedValue([o]);
        orderDisputeCounts.mockResolvedValue(new Map([[o.orderGid, 1]]));

        await runReconcile();
        const ex = await prisma.paymentException.findFirst({ where: { kind: "CHARGEBACK", processId } });
        expect(ex?.severity).toBe("CRITICAL");
    });

    it("does not raise AMOUNT_MISMATCH on a couponed order carrying the membership item (post-activation)", async () => {
        const oid = `${TAG}-203`;
        const { processId } = await makeApplicant({ email: `revcoupon-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, financialStatus: "PAID", totalCents: 2000, discountCents: 3000, discountCodes: ["VOLUNTEER50"] })]);
        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { kind: "AMOUNT_MISMATCH", processId } })).toBe(0);
    });

    it("raises DISCOUNT_UNAUTHORIZED on an already-ACTIVATED non-volunteer order that used the volunteer code", async () => {
        // The webhook activated this in real time (order recorded on the process), so
        // the forward pass never re-examines it — the reversal loop is the daily audit.
        const oid = `${TAG}-204`;
        const { processId } = await makeApplicant({ email: `revvol-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid, isVolunteerFamily: false });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, financialStatus: "PAID", totalCents: 2000, discountCents: 3000, discountCodes: [VOLUNTEER_CODE] })]);
        await runReconcile();
        // Never auto-reverted — flagged for the board.
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", processId } })).toBe(1);
    });

    it("raises CANCELLED for a cancelled order", async () => {
        const oid = `${TAG}-202`;
        const { processId } = await makeApplicant({ email: `can-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, cancelledAt: new Date() })]);
        await runReconcile();
        expect(await prisma.paymentException.findFirst({ where: { kind: "CANCELLED", processId } })).toBeTruthy();
    });
});

describe("a membership order refunded only on its other line", () => {
    const DONATION_VARIANT = "variant-donation-1";
    // The membership line stays on the order; the donation line beside it was refunded.
    const partlyRefunded = (legacyId: string, customerEmail: string | null = null) =>
        order({ legacyId, customerEmail, financialStatus: "PARTIALLY_REFUNDED", totalCents: 7000, subtotalCents: 7000, totalRefundedCents: 2000 });
    const lines = (orderGid: string): IncomeMirrorLineRow[] => [
        { orderGid, variantId: MEMBERSHIP_VARIANT, title: null, sku: null, quantity: 1, currentQuantity: 1, priceCents: 5000, discountCents: 0 },
        { orderGid, variantId: DONATION_VARIANT, title: null, sku: null, quantity: 1, currentQuantity: 0, priceCents: 2000, discountCents: 0 },
    ];

    beforeEach(() => {
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT, DONATION_VARIANT]);
        incomeOrderLines.mockImplementation(async (gids: string[]) => gids.flatMap(lines));
    });

    it("raises a refund for the Board on the active membership it paid, from the webhook and the daily pass alike", async () => {
        const oid = `${TAG}-920`;
        const { processId } = await makeApplicant({ email: `partline-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([partlyRefunded(oid)]);

        expect(await raiseReversalByOrderId(oid, "REFUND", [], `${oid}-r1`)).toBe(true);
        expect(await prisma.paymentException.findMany({ where: { processId }, select: { kind: true, status: true } })).toEqual([{ kind: "REFUND", status: "OPEN" }]);

        await runReconcile();
        expect(await prisma.paymentException.findMany({ where: { processId }, select: { kind: true, status: true } })).toEqual([{ kind: "REFUND", status: "OPEN" }]);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId }, select: { status: true, paidAt: true } }))
            .toEqual({ status: "ACTIVE", paidAt: expect.any(Date) });
    });

    it("does not activate an unpaid application it would have paid for", async () => {
        const email = `partlineunpaid-${TAG}@ex.com`;
        const oid = `${TAG}-921`;
        const { processId } = await makeApplicant({ email, status: "PENDING_PAYMENT", bgCleared: true });
        const o = partlyRefunded(oid, email);
        ordersByLegacyIds.mockResolvedValue([o]);
        ordersSyncedAfter.mockResolvedValue([o]);
        const unpaid = { status: "PENDING_PAYMENT", paidAt: null, shopifyOrderId: null };
        const proc = () => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId }, select: { status: true, paidAt: true, shopifyOrderId: true } });

        // The refunds webhook lands before the paid webhook.
        await raiseReversalByOrderId(oid, "REFUND", [], `${oid}-r1`);
        expect((await activateByProcessId(processId, oid, { appliesToYear: null })).outcome).toBe("refunded");
        expect(await proc()).toEqual(unpaid);

        await runReconcile();
        expect(await proc()).toEqual(unpaid);
        expect(await prisma.paymentException.count({ where: { processId, kind: "REVERSED_BEFORE_ACTIVATION" } })).toBe(1);
    });
});

describe("program member-code entitlement (judged at the money event)", () => {
    it("does NOT flag a settled past order when the household is later deactivated — status change alone is not evidence", async () => {
        // A board member REVOKEing a household through ordinary membership ops must
        // not give its past member-priced program orders a fraud-shaped flag the next
        // morning. Entitlement is judged when the money moved and never re-derived,
        // so the daily sweep must leave an unreversed, already-ACTIVE order alone.
        const oid = `${TAG}-500`;
        const { personId, programId } = await makeProgramEnrollment({ email: `prgrevoked-${TAG}@ex.com`, status: "ACTIVE", membership: "REVOKED", shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, financialStatus: "PAID", discountCodes: [`PRG${programId}-ABCD1234`] })]);

        await runReconcile();
        expect((await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } } }))?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(0);

        // ...and it stays quiet run after run — no reopen loop against the household.
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(0);
    });

    it("still raises REFUND on a member-priced enrollment whose money actually came back out", async () => {
        // Guard for the delete above: dropping the entitlement branch must not take
        // the ordinary reversal classification with it.
        const oid = `${TAG}-501`;
        const { programId } = await makeProgramEnrollment({ email: `prgrefund-${TAG}@ex.com`, status: "ACTIVE", membership: "ACTIVE", shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([
            order({ legacyId: oid, financialStatus: "REFUNDED", totalRefundedCents: 5000, discountCodes: [`PRG${programId}-ABCD1234`] }),
        ]);

        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", shopifyOrderId: oid } })).toBe(1);
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(0);
    });

    it("activates normally when the paying household IS fee-settled through the program's coverage date", async () => {
        // The entitled money event: same code, same forward path, no flag.
        const oid = `${TAG}-502`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `prgent-${TAG}@ex.com`, status: "PENDING", membership: "ACTIVE" });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([
            order({
                legacyId: oid,
                customerEmail: null,
                discountCodes: [`prg${programId}-abcd1234`],
                noteAttributes: await signedAttrs(programId, String(personId)),
            }),
        ]);

        await runReconcile();
        const p = await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } } });
        expect(p?.status).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(0);
    });

    it("raises DISCOUNT_UNAUTHORIZED and does NOT activate a PENDING enrollment when the order carries the program's PRG code and the household is unentitled", async () => {
        const email = `prgfwd-${TAG}@ex.com`;
        const oid = `${TAG}-510`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        // Preferred attribute path (mirrors the enroll checkout link) — no customer
        // email on the order at all, so the attribute alone must carry it.
        ordersSyncedAfter.mockResolvedValue([
            order({
                legacyId: oid,
                customerEmail: null,
                discountCodes: [`PRG${programId}-ABCD1234`],
                noteAttributes: await signedAttrs(programId, String(personId)),
            }),
        ]);

        await runReconcile();
        const p = await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } } });
        expect(p?.status).toBe("PENDING");
        expect(p?.shopifyOrderId).toBeNull();
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(1);

        // Idempotent: never activated, so the order is re-examined every run — the
        // exception still must not duplicate.
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "DISCOUNT_UNAUTHORIZED", shopifyOrderId: oid } })).toBe(1);
    });
});

describe("program order entitlement (same check as the webhook)", () => {
    const statusOf = async (programId: number, personId: number) =>
        (await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } } }))?.status;
    const kinds = async (oid: string) => (await prisma.paymentException.findMany({ where: { shopifyOrderId: oid } })).map((e) => e.kind);

    /** A second household member enrolled PENDING in the same program. */
    async function addSibling(householdId: number, programId: number, email: string): Promise<number> {
        const sib = await fixtureClient.person.create({ data: { email: `sib-${email}`, name: `Sib ${email}`, householdId } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: sib.id, status: "PENDING" } });
        return sib.id;
    }

    it("raises NO_ITEM and does not activate when the attributed order lacks the program variant", async () => {
        const oid = `${TAG}-600`;
        const { personId, programId } = await makeProgramEnrollment({ email: `ent-noitem-${TAG}@ex.com`, status: "PENDING" });
        orderLines.mockResolvedValue([{ variantId: "variant-tshirt-99", quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: await signedAttrs(programId, String(personId)) })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual(["NO_ITEM"]);
        await runReconcile();
        expect(await kinds(oid)).toEqual(["NO_ITEM"]);
    });

    it("activates nobody and raises AMOUNT_MISMATCH when the order buys fewer seats than people awaiting payment", async () => {
        const oid = `${TAG}-601`;
        const email = `ent-short-${TAG}@ex.com`;
        const { householdId, personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        const sibId = await addSibling(householdId, programId, email);
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: await signedAttrs(programId, `${personId},${sibId}`) })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await statusOf(programId, sibId)).toBe("PENDING");
        // One per child the order names: which one it pays for is unknown.
        const raised = await prisma.paymentException.findMany({ where: { shopifyOrderId: oid }, orderBy: { personId: "asc" } });
        expect(raised.map((e) => [e.kind, e.personId])).toEqual([["AMOUNT_MISMATCH", Math.min(personId, sibId)], ["AMOUNT_MISMATCH", Math.max(personId, sibId)]]);
    });

    it("activates nobody and raises MIXED_HOUSEHOLDS when the order names children of two households", async () => {
        const oid = `${TAG}-698`;
        const email = `ent-mixed-${TAG}@ex.com`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        const otherHouseholdId = await householdWithLead(fixtureClient, { name: `HH ${TAG} other-${email}` });
        const other = await fixtureClient.person.create({ data: { email: `other-${email}`, name: `Other ${email}`, householdId: otherHouseholdId } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: other.id, status: "PENDING" } });
        orderLines.mockResolvedValue([{ variantId, quantity: 2, currentQuantity: 2 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: await signedAttrs(programId, `${personId},${other.id}`) })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await statusOf(programId, other.id)).toBe("PENDING");
        const raised = await prisma.paymentException.findMany({ where: { shopifyOrderId: oid }, orderBy: { personId: "asc" } });
        expect(raised.map((e) => [e.kind, e.personId])).toEqual([["MIXED_HOUSEHOLDS", Math.min(personId, other.id)], ["MIXED_HOUSEHOLDS", Math.max(personId, other.id)]]);
    });

    it("activates everyone when the order buys a seat per person", async () => {
        const oid = `${TAG}-602`;
        const email = `ent-full-${TAG}@ex.com`;
        const { householdId, personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        const sibId = await addSibling(householdId, programId, email);
        orderLines.mockResolvedValue([{ variantId, quantity: 2, currentQuantity: 2 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, noteAttributes: await signedAttrs(programId, `${personId},${sibId}`) })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
        expect(await statusOf(programId, sibId)).toBe("ACTIVE");
        expect(await kinds(oid)).toEqual([]);
    });

    it("raises AMOUNT_MISMATCH and changes nobody when an activated order is edited down to fewer seats than people on it", async () => {
        const oid = `${TAG}-603`;
        const email = `ent-editdown-${TAG}@ex.com`;
        const { householdId, personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        const sibId = await addSibling(householdId, programId, email);
        const o = order({ legacyId: oid, noteAttributes: await signedAttrs(programId, `${personId},${sibId}`) });
        orderLines.mockResolvedValue([{ variantId, quantity: 2, currentQuantity: 2 }]);
        ordersSyncedAfter.mockResolvedValue([o]);
        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
        expect(await statusOf(programId, sibId)).toBe("ACTIVE");

        // Staff lower the line to 1 seat in Shopify with no refund: still PAID, nothing refunded.
        const edited = { ...o, updatedAt: new Date() };
        const line: IncomeMirrorLineRow = { orderGid: o.orderGid, variantId, title: null, sku: null, quantity: 2, currentQuantity: 1, priceCents: 5000, discountCents: 0 };
        orderLines.mockResolvedValue([{ variantId, quantity: 2, currentQuantity: 1 }]);
        incomeOrderLines.mockResolvedValue([line]);
        ordersSyncedAfter.mockResolvedValue([edited]);
        ordersByLegacyIds.mockResolvedValue([edited]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
        expect(await statusOf(programId, sibId)).toBe("ACTIVE");
        const raised = await prisma.paymentException.findMany({ where: { shopifyOrderId: oid } });
        expect(raised.map((e) => [e.kind, e.programId, e.personId])).toEqual([["AMOUNT_MISMATCH", programId, Math.min(personId, sibId)]]);

        await runReconcile();
        expect(await kinds(oid)).toEqual(["AMOUNT_MISMATCH"]);
    });

    it("raises nothing for an activated order whose current seats still cover everyone on it", async () => {
        const oid = `${TAG}-612`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-covered-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const o = order({ legacyId: oid });
        ordersByLegacyIds.mockResolvedValue([o]);
        incomeOrderLines.mockResolvedValue([{ orderGid: o.orderGid, variantId, title: null, sku: null, quantity: 2, currentQuantity: 1, priceCents: 5000, discountCents: 0 }]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
        expect(await kinds(oid)).toEqual([]);
    });

    it("does not count a withdrawn person on the order as a seat holder", async () => {
        const oid = `${TAG}-613`;
        const email = `ent-seat-withdrawn-${TAG}@ex.com`;
        const { householdId, personId, programId, variantId } = await makeProgramEnrollment({ email, status: "ACTIVE", shopifyOrderId: oid });
        await fixtureClient.programParticipant.update({ where: { programId_personId: { programId, personId } }, data: { status: "WITHDRAWN", endedAt: new Date() } });
        const sib = await fixtureClient.person.create({ data: { email: `sib-${email}`, name: `Sib ${email}`, householdId } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: sib.id, status: "ACTIVE", shopifyOrderId: oid } });
        await spendFixtureSeat(programId, sib.id, oid);
        const o = order({ legacyId: oid });
        ordersByLegacyIds.mockResolvedValue([o]);
        incomeOrderLines.mockResolvedValue([{ orderGid: o.orderGid, variantId, title: null, sku: null, quantity: 2, currentQuantity: 1, priceCents: 5000, discountCents: 0 }]);

        await runReconcile();
        expect(await statusOf(programId, sib.id)).toBe("ACTIVE");
        expect(await kinds(oid)).toEqual([]);
    });

    it.each([
        ["PARTIALLY_REFUNDED", { financialStatus: "PARTIALLY_REFUNDED", totalRefundedCents: 1000 }],
        ["VOIDED", { financialStatus: "VOIDED" }],
        ["cancelled", { cancelledAt: new Date() }],
    ])("raises REVERSED_BEFORE_ACTIVATION and does not activate a %s order", async (label, over) => {
        const oid = `${TAG}-603-${label}`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-rev-${label}-${TAG}@ex.com`, status: "PENDING" });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, ...over, noteAttributes: await signedAttrs(programId, String(personId)) })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual(["REVERSED_BEFORE_ACTIVATION"]);
    });

    const attributed = async (oid: string, programId: number, ids: string) =>
        order({ legacyId: oid, noteAttributes: await signedAttrs(programId, ids) });

    it.each([
        ["already paid on another order", `${TAG}-old-order`],
        ["comped or approved (no order)", undefined],
    ])("raises DUPLICATE_PAYMENT, changing nothing, when the child is %s", async (_label, priorOrder) => {
        const oid = `${TAG}-607-${priorOrder ? "paid" : "comp"}`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-dup-${priorOrder ? "paid" : "comp"}-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: priorOrder });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([await attributed(oid, programId, String(personId))]);

        await runReconcile();
        const row = await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } } });
        expect(row?.shopifyOrderId).toBe(priorOrder ?? null);
        const raised = await prisma.paymentException.findMany({ where: { shopifyOrderId: oid } });
        expect(raised.map((e) => [e.kind, e.personId])).toEqual([["DUPLICATE_PAYMENT", personId]]);
        await runReconcile();
        expect(await kinds(oid)).toEqual(["DUPLICATE_PAYMENT"]);
    });

    it("raises UNCLAIMED_SEATS when the child named has no enrollment (withdrawn or expired)", async () => {
        const oid = `${TAG}-608`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-gone-${TAG}@ex.com`, status: "PENDING" });
        await fixtureClient.programParticipant.delete({ where: { programId_personId: { programId, personId } } });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([await attributed(oid, programId, String(personId))]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBeUndefined();
        expect(await kinds(oid)).toEqual(["UNCLAIMED_SEATS"]);
    });

    it("raises nothing for an order whose child it activated was later withdrawn by the board", async () => {
        const oid = `${TAG}-608w`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-withdrawn-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await fixtureClient.programParticipant.delete({ where: { programId_personId: { programId, personId } } });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([await attributed(oid, programId, String(personId))]);

        await runReconcile();
        expect(await kinds(oid)).toEqual([]);
    });

    it("raises nothing for an order whose child withdrew and was since comped back in", async () => {
        const oid = `${TAG}-608r`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-reenrol-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const where = { programId_personId: { programId, personId } };
        await fixtureClient.programParticipant.update({ where, data: { status: "WITHDRAWN", endedAt: new Date() } });
        // Re-enrolment clears the old order from the row.
        await fixtureClient.programParticipant.update({ where, data: { status: "ACTIVE", endedAt: null, shopifyOrderId: null } });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([await attributed(oid, programId, String(personId))]);

        await runReconcile();
        expect(await kinds(oid)).toEqual([]);
    });

    it("activates and raises UNCLAIMED_SEATS when the order buys more seats than people awaiting", async () => {
        const oid = `${TAG}-609`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-extra-${TAG}@ex.com`, status: "PENDING" });
        orderLines.mockResolvedValue([{ variantId, quantity: 3, currentQuantity: 3 }]);
        ordersSyncedAfter.mockResolvedValue([await attributed(oid, programId, String(personId))]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
        expect(await kinds(oid)).toEqual(["UNCLAIMED_SEATS"]);
    });

    it("raises nothing for siblings paying on separate orders", async () => {
        const email = `ent-sibs-${TAG}@ex.com`;
        const { householdId, personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        const sibId = await addSibling(householdId, programId, email);
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([await attributed(`${TAG}-610a`, programId, String(personId)), await attributed(`${TAG}-610b`, programId, String(sibId))]);

        await runReconcile();
        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
        expect(await statusOf(programId, sibId)).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { programId } })).toBe(0);
    });

    /** Withdraws an active child, then re-enrolls them unpaid: the new stint holds no order. */
    async function withdrawAndReenrol(programId: number, personId: number): Promise<void> {
        const where = { programId_personId: { programId, personId } };
        await fixtureClient.programParticipant.update({ where, data: { status: "WITHDRAWN", endedAt: new Date() } });
        await fixtureClient.programParticipant.update({ where, data: { status: "PENDING", endedAt: null, shopifyOrderId: null } });
    }

    /** Removes an active child, then enrolls them again unpaid. */
    async function removeAndReenrol(programId: number, personId: number): Promise<void> {
        await fixtureClient.programParticipant.delete({ where: { programId_personId: { programId, personId } } });
        await fixtureClient.programParticipant.create({ data: { programId, personId, status: "PENDING" } });
    }

    const paidOrder = (oid: string, lines: EntitlementOrder["lines"], checkoutSig: string | null = null): EntitlementOrder =>
        ({ legacyId: oid, financialStatus: "PAID", cancelledAt: null, totalRefundedCents: 0, discountCents: 0, lines, checkoutSig });

    it.each([
        ["withdrew", withdrawAndReenrol],
        ["was removed", removeAndReenrol],
    ])("leaves a child who %s and re-enrolled pending when the order that paid before is re-scanned, raising nothing", async (label, leave) => {
        const oid = `${TAG}-614-${label.replace(/ /g, "-")}`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-spent-${label.replace(/ /g, "-")}-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await leave(programId, personId);
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([await attributed(oid, programId, String(personId))]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual([]);
        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual([]);
    });

    it("counts a sibling still active on the order as a spent seat: a re-enrolled sibling stays pending", async () => {
        const oid = `${TAG}-615`;
        const email = `ent-spent-sib-${TAG}@ex.com`;
        const { householdId, programId, variantId } = await makeProgramEnrollment({ email, status: "ACTIVE", shopifyOrderId: oid });
        const sib = await fixtureClient.person.create({ data: { email: `sib-${email}`, name: `Sib ${email}`, householdId } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: sib.id, status: "ACTIVE", shopifyOrderId: oid } });
        await spendFixtureSeat(programId, sib.id, oid);
        await withdrawAndReenrol(programId, sib.id);

        const judged = await orderEntitlesEnrollment(paidOrder(oid, [{ variantId, quantity: 2, currentQuantity: 2 }]), programId, [sib.id]);
        expect(judged).toEqual({ ok: false, kind: null, spent: true });
        expect(await statusOf(programId, sib.id)).toBe("PENDING");
    });

    it("honours a seat an edit added to an order that already activated someone", async () => {
        const oid = `${TAG}-616`;
        const email = `ent-spent-added-${TAG}@ex.com`;
        const { householdId, programId, variantId } = await makeProgramEnrollment({ email, status: "ACTIVE", shopifyOrderId: oid });
        const sibId = await addSibling(householdId, programId, email);
        // The edit arrives as a new line beside the original one.
        const lines = [{ variantId, quantity: 1, currentQuantity: 1 }, { variantId, quantity: 1, currentQuantity: 1 }];

        const judged = await orderEntitlesEnrollment(paidOrder(oid, lines, signCheckout(programId, [sibId], householdId)), programId, [sibId]);
        expect(judged).toEqual({ ok: true, surplus: undefined });
        await activateProgramEnrollment({ programId, personIds: [sibId], shopifyOrderId: oid, lines });
        expect(await statusOf(programId, sibId)).toBe("ACTIVE");
    });

    it("pays for nobody new once an edit lowers the order's seats to those already spent", async () => {
        const oid = `${TAG}-617`;
        const email = `ent-spent-lowered-${TAG}@ex.com`;
        const { householdId, programId, variantId } = await makeProgramEnrollment({ email, status: "ACTIVE", shopifyOrderId: oid });
        const sib = await fixtureClient.person.create({ data: { email: `sib-${email}`, name: `Sib ${email}`, householdId } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: sib.id, status: "ACTIVE", shopifyOrderId: oid } });
        await spendFixtureSeat(programId, sib.id, oid);
        await withdrawAndReenrol(programId, sib.id);

        const judged = await orderEntitlesEnrollment(paidOrder(oid, [{ variantId, quantity: 2, currentQuantity: 1 }]), programId, [sib.id]);
        expect(judged).toEqual({ ok: false, kind: null, spent: true });
        expect(await statusOf(programId, sib.id)).toBe("PENDING");
    });

    it("judges seats by the current quantity: a seat an edit removed pays for nobody", async () => {
        const oid = `${TAG}-618`;
        const email = `ent-spent-current-${TAG}@ex.com`;
        const { householdId, programId, variantId } = await makeProgramEnrollment({ email, status: "ACTIVE", shopifyOrderId: oid });
        const sibId = await addSibling(householdId, programId, email);

        const judged = await orderEntitlesEnrollment(paidOrder(oid, [{ variantId, quantity: 2, currentQuantity: 1 }]), programId, [sibId]);
        expect(judged).toEqual({ ok: false, kind: null, spent: true });
        expect(await statusOf(programId, sibId)).toBe("PENDING");
    });

    it("counts a child a restocking refund removed as spent once: the replayed payment-time order still pays for the free seat, and the refunded order pays for nobody", async () => {
        const oid = `${TAG}-619`;
        const email = `ent-spent-refunded-${TAG}@ex.com`;
        const { householdId, personId, programId, variantId } = await makeProgramEnrollment({ email, status: "ACTIVE", shopifyOrderId: oid });
        const refunded = await fixtureClient.person.create({ data: { email: `refunded-${email}`, name: `Refunded ${email}`, householdId } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: refunded.id, status: "ACTIVE", shopifyOrderId: oid } });
        await spendFixtureSeat(programId, refunded.id, oid);
        await fixtureClient.programParticipant.delete({ where: { programId_personId: { programId, personId: refunded.id } } });
        const sibId = await addSibling(householdId, programId, email);

        // A redelivered orders/paid carries the order as it was paid: three seats, nothing refunded.
        const replay = await orderEntitlesEnrollment(paidOrder(oid, [{ variantId, quantity: 3, currentQuantity: 3 }], signCheckout(programId, [sibId], householdId)), programId, [sibId]);
        expect(replay).toEqual({ ok: true, surplus: undefined });
        // The mirror sees the refund, and a refunded order activates nobody.
        const mirrored = { ...paidOrder(oid, [{ variantId, quantity: 3, currentQuantity: 2 }]), financialStatus: "PARTIALLY_REFUNDED", totalRefundedCents: 5000 };
        expect(await orderEntitlesEnrollment(mirrored, programId, [sibId])).toEqual({ ok: false, kind: "REVERSED_BEFORE_ACTIVATION" });
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
    });

    it("waits on an order not yet paid: no activation, no exception", async () => {
        const oid = `${TAG}-604`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-unpaid-${TAG}@ex.com`, status: "PENDING" });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, financialStatus: "PARTIALLY_PAID", noteAttributes: await signedAttrs(programId, String(personId)) })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual([]);
    });

    it("email fallback leaves a lead's merchandise order untouched", async () => {
        const oid = `${TAG}-605`;
        const email = `ent-merch-${TAG}@ex.com`;
        const { personId, programId } = await makeProgramEnrollment({ email, status: "PENDING" });
        orderLines.mockResolvedValue([{ variantId: "variant-tshirt-99", quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual([]);
    });

    it("a mixed membership + program order recovers BOTH the membership and the program seat", async () => {
        const oid = `${TAG}-607`;
        const { processId } = await makeApplicant({ email: `mixed-mem-${TAG}@ex.com`, status: "PENDING_PAYMENT", bgCleared: true });
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `mixed-prg-${TAG}@ex.com`, status: "PENDING" });
        orderLineVariantIds.mockResolvedValue([MEMBERSHIP_VARIANT, variantId]);
        orderLines.mockResolvedValue([{ variantId: MEMBERSHIP_VARIANT, quantity: 1, currentQuantity: 1 }, { variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([
            order({ legacyId: oid, noteAttributes: [...attrs({ Membership_Process_ID: String(processId) }), ...await signedAttrs(programId, String(personId))] }),
        ]);

        await runReconcile();
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await statusOf(programId, personId)).toBe("ACTIVE");
        expect(await kinds(oid)).toEqual([]);

        await runReconcile();
        expect(await kinds(oid)).toEqual([]);
    });

    it("email fallback raises UNMATCHED_ORDER and activates nobody: an unsigned order can't show which household paid", async () => {
        const oid = `${TAG}-606`;
        const email = `ent-fallback-${TAG}@ex.com`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        orderLines.mockResolvedValue([{ variantId, quantity: 1, currentQuantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([order({ legacyId: oid, customerEmail: email })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual(["UNMATCHED_ORDER"]);
    });

    it("raises UNMATCHED_ORDER and activates nobody when the signature was made for another household", async () => {
        const oid = `${TAG}-699`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `ent-foreign-${TAG}@ex.com`, status: "PENDING" });
        const foreignHh = await prisma.household.create({ data: { name: `HH ${TAG} foreign` } });
        orderLines.mockResolvedValue([{ variantId, quantity: 1 }]);
        ordersSyncedAfter.mockResolvedValue([order({
            legacyId: oid,
            noteAttributes: attrs({ Program_ID: String(programId), CheckMeIn_Account_ID: String(personId), CheckMeIn_Checkout_Sig: signCheckout(programId, [personId], foreignHh.id) }),
        })]);

        await runReconcile();
        expect(await statusOf(programId, personId)).toBe("PENDING");
        expect(await kinds(oid)).toEqual(["UNMATCHED_ORDER"]);
    });
});

describe("a paid program order nobody claimed", () => {
    const rows = (oid: string) =>
        prisma.paymentException.findMany({ where: { shopifyOrderId: oid }, orderBy: { id: "asc" }, select: { kind: true, status: true, programId: true, personId: true, reason: true } });
    const seat = (variantId: string, n = 1) => ({ variantId, quantity: n, currentQuantity: n });
    /** A program whose only enrollee already holds an active place, so nobody waits to pay. */
    const program = (label: string) => makeProgramEnrollment({ email: `unclaimed-${label}-${TAG}@example.com`, status: "ACTIVE" });
    const nameOf = async (id: number) => (await prisma.program.findUniqueOrThrow({ where: { id }, select: { name: true } })).name;

    async function pass(o: MirrorOrder, lines: ReturnType<typeof seat>[]) {
        orderLines.mockResolvedValue(lines);
        ordersSyncedAfter.mockResolvedValue([o]);
        expect((await runReconcile()).failed).toBe(0);
    }

    it("says what was bought, that nobody was enrolled, and what the Board can do", () => {
        expect(boughtOutsideApp([{ programName: "Robotics", count: 1 }])).toBe(
            "The order bought 1 place in Robotics straight from the store, not through the app's checkout, and the app found no claimed place waiting for the buyer. Nobody was enrolled. If you know the family, have them claim a place in the app, then match this order to it by hand on the program's roster. Otherwise refund it in the store.",
        );
        expect(boughtOutsideApp([{ programName: "Robotics", count: 2 }, { programName: "Chess", count: 1 }])).toContain("bought 2 places in Robotics and 1 place in Chess straight");
    });

    it.each([
        ["has no email", "noemail", null],
        ["has an email no household lead uses", "stranger", `stranger-${TAG}@example.com`],
        ["is from a household with no waiting place", "nowait", `unclaimed-nowait-${TAG}@example.com`],
    ])("raises one problem naming the program and no person when the order %s, moving no seat or stock", async (_label, key, customerEmail) => {
        const oid = `${TAG}-unclaimed-900-${key}`;
        const { programId, variantId } = await program(key);
        const o = order({ legacyId: oid, customerEmail });

        await pass(o, [seat(variantId)]);
        await pass(o, [seat(variantId)]);

        expect(await rows(oid)).toEqual([
            { kind: "UNCLAIMED_SEATS", status: "OPEN", programId, personId: null, reason: boughtOutsideApp([{ programName: await nameOf(programId), count: 1 }]) },
        ]);
        expect(await prisma.programParticipant.count({ where: { programId } })).toBe(1);
        expect(adjustInventory).not.toHaveBeenCalled();
    });

    it("raises an order for the reserved-seat item", async () => {
        const oid = `${TAG}-unclaimed-901`;
        const { programId } = await program("reserved");
        await prisma.program.update({ where: { id: programId }, data: { claimantShopifyVariantId: `reserved-seat-${TAG}` } });
        await pass(order({ legacyId: oid }), [seat(`reserved-seat-${TAG}`)]);
        expect(await rows(oid)).toMatchObject([{ kind: "UNCLAIMED_SEATS", programId }]);
    });

    it("raises an order for a finished program, which keeps its store item ids", async () => {
        const oid = `${TAG}-unclaimed-902`;
        const { programId, variantId } = await program("finished");
        await prisma.program.update({ where: { id: programId }, data: { phase: "FINISHED" } });
        await pass(order({ legacyId: oid }), [seat(variantId)]);
        expect(await rows(oid)).toMatchObject([{ kind: "UNCLAIMED_SEATS", programId }]);
    });

    it("passes over an order for a program made free, whose store item ids are gone", async () => {
        const oid = `${TAG}-unclaimed-903`;
        const { programId, variantId } = await program("free");
        await prisma.program.update({ where: { id: programId }, data: { shopifyVariantId: null } });
        await pass(order({ legacyId: oid }), [seat(variantId)]);
        expect(await rows(oid)).toEqual([]);
    });

    it("passes over an order for merchandise or a donation", async () => {
        const oid = `${TAG}-unclaimed-904`;
        await pass(order({ legacyId: oid }), [seat("variant-tshirt-99")]);
        expect(await rows(oid)).toEqual([]);
    });

    it("raises only the program half of a cart whose membership half activates", async () => {
        const oid = `${TAG}-unclaimed-905`;
        const { processId } = await makeApplicant({ email: `unclaimed-mixed-mem-${TAG}@example.com`, status: "PENDING_PAYMENT", bgCleared: true });
        const { programId, variantId } = await program("mixed");
        await pass(order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: String(processId) }) }), [seat(MEMBERSHIP_VARIANT), seat(variantId)]);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe("ACTIVE");
        expect(await rows(oid)).toMatchObject([{ kind: "UNCLAIMED_SEATS", programId }]);
    });

    it("raises the program half beside a membership half nobody can place", async () => {
        const oid = `${TAG}-unclaimed-906`;
        const { programId, variantId } = await program("mixed-unread");
        const o = order({ legacyId: oid, noteAttributes: attrs({ Membership_Process_ID: "abc" }) });
        await pass(o, [seat(MEMBERSHIP_VARIANT), seat(variantId)]);
        await pass(o, [seat(MEMBERSHIP_VARIANT), seat(variantId)]);
        expect(await rows(oid)).toMatchObject([{ kind: "UNMATCHED_ORDER", programId: null }, { kind: "UNCLAIMED_SEATS", programId }]);
    });

    it("raises one problem naming every program on the order", async () => {
        const oid = `${TAG}-unclaimed-907`;
        const a = await program("two-a");
        const b = await program("two-b");
        await pass(order({ legacyId: oid }), [seat(a.variantId, 2), seat(b.variantId)]);
        const seats = [{ programName: await nameOf(a.programId), count: 2 }, { programName: await nameOf(b.programId), count: 1 }];
        expect(await rows(oid)).toMatchObject([{ kind: "UNCLAIMED_SEATS", programId: a.programId, reason: boughtOutsideApp(seats) }]);
    });

    it.each([
        ["unpaid", { financialStatus: "PENDING" }],
        ["authorized", { financialStatus: "AUTHORIZED" }],
        ["refunded", { financialStatus: "REFUNDED", totalRefundedCents: 5000 }],
        ["partly refunded", { financialStatus: "PARTIALLY_REFUNDED", totalRefundedCents: 1000 }],
        ["cancelled", { cancelledAt: new Date() }],
    ])("raises nothing for an order that is %s", async (label, over) => {
        const key = label.replace(/ /g, "-");
        const oid = `${TAG}-unclaimed-908-${key}`;
        const { variantId } = await program(key);
        await pass(order({ legacyId: oid, ...over }), [seat(variantId)]);
        expect(await rows(oid)).toEqual([]);
    });

    it("raises nothing once an edit took every program seat off the order", async () => {
        const oid = `${TAG}-unclaimed-909`;
        const { variantId } = await program("edited-off");
        await pass(order({ legacyId: oid }), [{ variantId, quantity: 1, currentQuantity: 0 }]);
        expect(await rows(oid)).toEqual([]);
    });

    it("raises nothing for an order matched by hand, even after the person it seated left", async () => {
        const oid = `${TAG}-unclaimed-910`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email: `unclaimed-matched-${TAG}@example.com`, status: "ACTIVE", shopifyOrderId: oid });
        await pass(order({ legacyId: oid }), [seat(variantId)]);
        expect(await rows(oid)).toEqual([]);
        await fixtureClient.programParticipant.delete({ where: { programId_personId: { programId, personId } } });
        await pass(order({ legacyId: oid }), [seat(variantId)]);
        expect(await rows(oid)).toEqual([]);
    });

    it("leaves a problem the Board resolved alone when the order syncs again", async () => {
        const oid = `${TAG}-unclaimed-911`;
        const { variantId } = await program("resolved");
        await pass(order({ legacyId: oid }), [seat(variantId)]);
        await prisma.paymentException.updateMany({ where: { shopifyOrderId: oid }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionNote: "kept as a donation" } });
        await pass(order({ legacyId: oid }), [seat(variantId)]);
        expect(await rows(oid)).toMatchObject([{ kind: "UNCLAIMED_SEATS", status: "RESOLVED" }]);
    });

    it.each(["OPEN", "RESOLVED"] as const)("adds nothing to an %s problem a person tracked from the match audit", async (status) => {
        const oid = `${TAG}-unclaimed-912-${status}`;
        const { variantId } = await program(`tracked-${status.toLowerCase()}`);
        await prisma.paymentException.create({ data: { kind: "UNMATCHED_ORDER", shopifyOrderId: oid, status } });
        await pass(order({ legacyId: oid }), [seat(variantId)]);
        expect(await rows(oid)).toMatchObject([{ kind: "UNMATCHED_ORDER", status }]);
    });

    it("adds nothing after the waiting place an earlier problem named has gone", async () => {
        const oid = `${TAG}-unclaimed-913`;
        const email = `unclaimed-lapsed-${TAG}@example.com`;
        const { personId, programId, variantId } = await makeProgramEnrollment({ email, status: "PENDING" });
        const o = order({ legacyId: oid, customerEmail: email });
        await pass(o, [seat(variantId)]);
        await fixtureClient.programParticipant.delete({ where: { programId_personId: { programId, personId } } });
        await pass(o, [seat(variantId)]);
        expect(await rows(oid)).toMatchObject([{ kind: "UNMATCHED_ORDER", programId, personId }]);
    });
});

describe("a paid membership order no application claims", () => {
    const rows = (oid: string) =>
        prisma.paymentException.findMany({ where: { shopifyOrderId: oid }, orderBy: { id: "asc" }, select: { kind: true, severity: true, status: true, processId: true, programId: true, personId: true, reason: true } });
    const line = (variantId: string) => ({ variantId, quantity: 1, currentQuantity: 1 });
    const unclaimed = { kind: "UNMATCHED_ORDER", severity: "WARN", status: "OPEN", processId: null, programId: null, personId: null, reason: MEMBERSHIP_BOUGHT_OUTSIDE_APP };

    async function pass(o: MirrorOrder, variantIds: string[]) {
        orderLines.mockResolvedValue(variantIds.map(line));
        ordersSyncedAfter.mockResolvedValue([o]);
        expect((await runReconcile()).failed).toBe(0);
    }

    it.each([
        ["has no email", "noemail", null],
        ["has an email no household lead uses", "stranger", `mem-stranger-${TAG}@example.com`],
        ["is from a household with nothing awaiting payment", "nowait", `mem-nowait-${TAG}@example.com`],
    ])("raises one problem across two passes and activates nobody when the order %s", async (_label, key, customerEmail) => {
        const oid = `${TAG}-mem-920-${key}`;
        const { processId, membershipId } = await makeApplicant({ email: `mem-${key === "stranger" ? "other" : key}-${TAG}@example.com`, status: "PENDING_BG_CLEARANCE" });
        const emails = await prisma.emailOutbox.count();
        notifyBoard.mockClear();

        await pass(order({ legacyId: oid, customerEmail }), [MEMBERSHIP_VARIANT]);
        await pass(order({ legacyId: oid, customerEmail }), [MEMBERSHIP_VARIANT]);

        expect(await rows(oid)).toEqual([unclaimed]);
        expect(notifyBoard.mock.calls.filter(([, kind]) => kind === "UNMATCHED_ORDER")).toHaveLength(1);
        expect(await prisma.emailOutbox.count()).toBe(emails);
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: processId } })).toMatchObject({ status: "PENDING_BG_CLEARANCE", paidAt: null, shopifyOrderId: null });
        expect((await prisma.orgMembership.findUnique({ where: { id: membershipId } }))?.status).toBe("NONE");
        expect(await prisma.orgMembershipProcess.count({ where: { shopifyOrderId: oid } })).toBe(0);
    });

    it.each([
        ["for merchandise or a donation", "merch", {}, "variant-tshirt-99"],
        ["not yet paid", "unpaid", { financialStatus: "PENDING" }, MEMBERSHIP_VARIANT],
        ["refunded", "refunded", { financialStatus: "REFUNDED", totalRefundedCents: 5000 }, MEMBERSHIP_VARIANT],
        ["partly refunded", "part", { financialStatus: "PARTIALLY_REFUNDED", totalRefundedCents: 1000 }, MEMBERSHIP_VARIANT],
        ["cancelled", "cancelled", { cancelledAt: new Date() }, MEMBERSHIP_VARIANT],
    ])("raises nothing for an order %s", async (_label, key, over, variantId) => {
        const oid = `${TAG}-mem-921-${key}`;
        await pass(order({ legacyId: oid, ...over }), [variantId]);
        expect(await rows(oid)).toEqual([]);
    });

    it("leaves a problem the Board resolved alone when the order syncs again", async () => {
        const oid = `${TAG}-mem-922`;
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        await prisma.paymentException.updateMany({ where: { shopifyOrderId: oid }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionNote: "granted by hand" } });
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toEqual([{ ...unclaimed, status: "RESOLVED" }]);
    });

    it.each(["OPEN", "RESOLVED"] as const)("adds nothing to an %s problem a person tracked from the match audit", async (status) => {
        const oid = `${TAG}-mem-923-${status}`;
        await prisma.paymentException.create({ data: { kind: "UNMATCHED_ORDER", shopifyOrderId: oid, status, reason: "tracked by hand" } });
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toMatchObject([{ status, reason: "tracked by hand" }]);
    });

    it("adds nothing beside a resolved problem that ties the order to an application", async () => {
        const oid = `${TAG}-mem-924`;
        const { processId } = await makeApplicant({ email: `mem-tied-${TAG}@example.com`, status: "ARCHIVED" });
        await prisma.paymentException.create({ data: { kind: "REVERSED_BEFORE_ACTIVATION", shopifyOrderId: oid, processId, status: "RESOLVED" } });
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toMatchObject([{ kind: "REVERSED_BEFORE_ACTIVATION", status: "RESOLVED" }]);
    });

    it("raises nothing for an order whose refund the Board recorded while the store still shows it paid", async () => {
        const oid = `${TAG}-mem-925`;
        const { processId } = await makeApplicant({ email: `mem-refunded-${TAG}@example.com`, status: "ARCHIVED" });
        await prisma.auditLog.create({ data: { ...systemActor("webhook:shopify-refund"), action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: processId, oldData: { shopifyOrderId: oid }, newData: { refundRecorded: true } } });
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toEqual([]);
    });

    it.each([
        ["names that application", "named", true],
        ["names none, while the family has another application awaiting payment", "unnamed", false],
    ])("raises one problem for an order recorded on a closed application when the order %s, and activates nobody", async (_label, key, named) => {
        const oid = `${TAG}-mem-928-${key}`;
        const email = `mem-closed-${key}-${TAG}@example.com`;
        const { processId, membershipId } = await makeApplicant({ email, status: "ARCHIVED", shopifyOrderId: oid });
        const next = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: membershipId, kind: "RENEWAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks("RENEWAL", "PENDING_PAYMENT"), contractSignedAt: new Date(), bgClearedAt: new Date() },
        });
        const o = order({ legacyId: oid, customerEmail: email, noteAttributes: named ? attrs({ Membership_Process_ID: String(processId) }) : null });
        const emails = await prisma.emailOutbox.count();

        await pass(o, [MEMBERSHIP_VARIANT]);
        await pass(o, [MEMBERSHIP_VARIANT]);

        const raised = { ...unclaimed, processId, reason: await explain({ cause: "nothing_due", processId, status: "ARCHIVED" }) };
        expect(await rows(oid)).toEqual([raised]);
        expect(await prisma.emailOutbox.count()).toBe(emails);
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: next.id } })).toMatchObject({ status: "PENDING_PAYMENT", paidAt: null, shopifyOrderId: null });

        await prisma.paymentException.updateMany({ where: { shopifyOrderId: oid }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionNote: "refunded" } });
        await pass(o, [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toEqual([{ ...raised, status: "RESOLVED" }]);
    });

    it("raises nothing for an order recorded on a closed application once the Board recorded its refund", async () => {
        const oid = `${TAG}-mem-929`;
        const { processId } = await makeApplicant({ email: `mem-closed-refunded-${TAG}@example.com`, status: "ARCHIVED", shopifyOrderId: oid });
        await prisma.auditLog.create({ data: { ...systemActor("webhook:shopify-refund"), action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: processId, oldData: { shopifyOrderId: oid }, newData: { refundRecorded: true } } });
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toEqual([]);
    });

    it("raises a payment recorded on a blocked application that has no problem yet", async () => {
        const oid = `${TAG}-mem-930`;
        const { processId } = await makeApplicant({ email: `mem-blocked-${TAG}@example.com`, status: "BLOCKED", paid: true, shopifyOrderId: oid });
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toMatchObject([{ kind: "PAID_WHILE_BLOCKED", severity: "WARN", status: "OPEN", processId }]);
    });

    it("raises program seats beside an earlier membership problem whose applications have since closed", async () => {
        const oid = `${TAG}-mem-931`;
        const email = `mem-several-${TAG}@example.com`;
        const a = await makeApplicant({ email, status: "PENDING_PAYMENT" });
        const b = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: a.membershipId, kind: "RENEWAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks("RENEWAL", "PENDING_PAYMENT"), contractSignedAt: new Date() },
        });
        const { programId, variantId } = await makeProgramEnrollment({ email: `mem-several-program-${TAG}@example.com`, status: "ACTIVE" });
        const reason = await explain({ cause: "membership_several_pending", processIds: [a.processId, b.id] });
        await pass(order({ legacyId: oid, customerEmail: email }), [MEMBERSHIP_VARIANT]);
        expect(await rows(oid)).toEqual([{ ...unclaimed, reason }]);

        await fixtureClient.orgMembershipProcess.updateMany({ where: { id: { in: [a.processId, b.id] } }, data: { status: "ARCHIVED" } });
        await pass(order({ legacyId: oid, customerEmail: email }), [MEMBERSHIP_VARIANT, variantId]);
        expect(await rows(oid)).toMatchObject([{ ...unclaimed, reason }, { kind: "UNCLAIMED_SEATS", status: "OPEN", programId }]);
    });

    it("raises the membership and the program seats of a mixed order as two problems", async () => {
        const oid = `${TAG}-mem-926`;
        const { programId, variantId } = await makeProgramEnrollment({ email: `mem-mixed-${TAG}@example.com`, status: "ACTIVE" });
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT, variantId]);
        await pass(order({ legacyId: oid }), [MEMBERSHIP_VARIANT, variantId]);
        expect(await rows(oid)).toMatchObject([unclaimed, { kind: "UNCLAIMED_SEATS", status: "OPEN", programId }]);
    });

    it("keeps both halves in the one problem when a mixed order's program is unclear too", async () => {
        const oid = `${TAG}-mem-927`;
        const email = `mem-two-programs-${TAG}@example.com`;
        const a = await makeProgramEnrollment({ email, status: "PENDING" });
        const b = await makeProgramEnrollment({ email: `mem-second-program-${TAG}@example.com`, status: "ACTIVE" });
        await fixtureClient.programParticipant.create({ data: { programId: b.programId, personId: a.personId, status: "PENDING" } });
        const reason = `${MEMBERSHIP_BOUGHT_OUTSIDE_APP} ${await explain({ cause: "several_programs", programIds: [a.programId, b.programId] })}`;

        for (let run = 0; run < 2; run++) {
            await pass(order({ legacyId: oid, customerEmail: email }), [MEMBERSHIP_VARIANT, a.variantId, b.variantId]);
            expect(await rows(oid)).toEqual([{ ...unclaimed, reason }]);
        }
        expect(await prisma.programParticipant.count({ where: { personId: a.personId, status: "PENDING" } })).toBe(2);
    });

    describe("when the order's program attributes cannot be read either", () => {
        const unreadableProgram = { Program_ID: "abc", CheckMeIn_Account_ID: "1" };
        const both = async (membership: Cause) => `${await explain(membership)} ${await explain({ cause: "program_attrs_unreadable" })}`;

        async function twoAwaiting(email: string) {
            const a = await makeApplicant({ email, status: "PENDING_PAYMENT" });
            const b = await fixtureClient.orgMembershipProcess.create({
                data: { orgMembershipId: a.membershipId, kind: "RENEWAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks("RENEWAL", "PENDING_PAYMENT"), contractSignedAt: new Date() },
            });
            return [a.processId, b.id];
        }

        async function expectBothKept(o: MirrorOrder, reason: string) {
            const emails = await prisma.emailOutbox.count();
            for (let run = 0; run < 2; run++) {
                await pass(o, [MEMBERSHIP_VARIANT]);
                expect(await rows(o.legacyId!)).toEqual([{ ...unclaimed, reason }]);
            }
            expect(await prisma.emailOutbox.count()).toBe(emails);
        }

        it.each<[string, string, Cause]>([
            ["an application number that cannot be read", "abc", { cause: "membership_attr_unreadable" }],
            ["an application that does not exist", "99999999", { cause: "membership_process_missing", processId: 99999999 }],
        ])("keeps both halves across two passes for %s", async (_label, processAttr, cause) => {
            const o = order({ legacyId: `${TAG}-mem-932-${cause.cause}`, noteAttributes: attrs({ ...unreadableProgram, Membership_Process_ID: processAttr }) });
            await expectBothKept(o, await both(cause));
        });

        it("keeps both halves for several applications awaiting payment, and after those applications close", async () => {
            const email = `mem-several-unreadable-${TAG}@example.com`;
            const processIds = await twoAwaiting(email);
            const reason = await both({ cause: "membership_several_pending", processIds });
            const o = order({ legacyId: `${TAG}-mem-933`, customerEmail: email, noteAttributes: attrs(unreadableProgram) });
            await expectBothKept(o, reason);
            expect(await prisma.orgMembershipProcess.count({ where: { id: { in: processIds }, status: "PENDING_PAYMENT", paidAt: null } })).toBe(2);

            await fixtureClient.orgMembershipProcess.updateMany({ where: { id: { in: processIds } }, data: { status: "ARCHIVED" } });
            await expectBothKept(o, reason);
        });

        it("leaves the problem as the Board resolved it", async () => {
            const oid = `${TAG}-mem-934`;
            const o = order({ legacyId: oid, noteAttributes: attrs({ ...unreadableProgram, Membership_Process_ID: "abc" }) });
            const reason = await both({ cause: "membership_attr_unreadable" });
            await pass(o, [MEMBERSHIP_VARIANT]);
            await prisma.paymentException.updateMany({ where: { shopifyOrderId: oid }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionNote: "refunded" } });
            await pass(o, [MEMBERSHIP_VARIANT]);
            expect(await rows(oid)).toEqual([{ ...unclaimed, status: "RESOLVED", reason }]);
        });
    });
});

describe("fast-path reversal webhook helper", () => {
    it("raiseReversalByOrderId maps an order to its process and is idempotent", async () => {
        const oid = `${TAG}-300`;
        const { processId } = await makeApplicant({ email: `fp-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        expect(await raiseReversalByOrderId(oid, "REFUND")).toBe(true);
        await raiseReversalByOrderId(oid, "REFUND");
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", processId } })).toBe(1);
    });

    /** A second child in the first enrollee's household, on the same program and order. */
    async function addSibling(e: { householdId: number; programId: number }, shopifyOrderId: string): Promise<number> {
        const kid = await fixtureClient.person.create({ data: { name: `Kid ${TAG} ${shopifyOrderId}`, householdId: e.householdId } });
        await fixtureClient.programParticipant.create({ data: { programId: e.programId, personId: kid.id, status: "ACTIVE", shopifyOrderId } });
        await spendFixtureSeat(e.programId, kid.id, shopifyOrderId);
        return kid.id;
    }
    const enrolled = (programId: number) => prisma.programParticipant.count({ where: { programId } });
    const statusOf = async (programId: number, personId: number) =>
        (await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } } }))?.status;

    const takenBack = () => adjustInventory.mock.calls.map(([, delta]) => delta);
    /** A refunds/create delivery; the same refundId again is a Shopify redelivery. */
    const refund = (oid: string, lines: Parameters<typeof raiseReversalByOrderId>[2], refundId = `${oid}-r1`) =>
        raiseReversalByOrderId(oid, "REFUND", lines, refundId);
    /** An enrollment in a program still on sale (the fixture's start date has passed). */
    async function makeOnSaleEnrollment(opts: Parameters<typeof makeProgramEnrollment>[0]) {
        const e = await makeProgramEnrollment(opts);
        await prisma.program.update({ where: { id: e.programId }, data: { offSaleAt: new Date("2099-01-01") } });
        return e;
    }

    it("a restocked refund after the sale has ended keeps the child and takes every restocked seat back off sale", async () => {
        const oid = `${TAG}-325`;
        const e = await makeOnSaleEnrollment({ email: `rs15-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await prisma.program.update({ where: { id: e.programId }, data: { saleEndedAt: new Date() } });
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 1, currentQuantity: 1 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        expect(await statusOf(e.programId, e.personId)).toBe("ACTIVE");
        expect(takenBack()).toEqual([-1]);
    });

    it("a restocked refund after the sale has ended on an order no row records takes the seat back off sale, once", async () => {
        const e = await makeOnSaleEnrollment({ email: `rs16-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: `${TAG}-326-paid` });
        await prisma.program.update({ where: { id: e.programId }, data: { saleEndedAt: new Date() } });
        const oid = `${TAG}-326`;
        expect(await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }])).toBe(false);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        expect(await enrolled(e.programId)).toBe(1);
        expect(takenBack()).toEqual([-1]);
    });

    it("a restocked refund before the sale has ended on an order no row records leaves the seat on sale", async () => {
        const e = await makeOnSaleEnrollment({ email: `rs17-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: `${TAG}-327-paid` });
        await refund(`${TAG}-327`, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        expect(await enrolled(e.programId)).toBe(1);
        expect(takenBack()).toEqual([]);
    });

    it("a test order gives back the public seats Shopify took, once per order", async () => {
        const e = await makeOnSaleEnrollment({ email: `rs18-${TAG}@ex.com`, status: "ACTIVE" });
        const oid = `${TAG}-328`;
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }, { variantId: "variant-unrelated", quantity: 1 }]);
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }]);
        expect(takenBack()).toEqual([2]);
    });

    it("a test order refunded with restock before the sale has ended takes its given-back seats back off sale, once", async () => {
        const e = await makeOnSaleEnrollment({ email: `rs19-${TAG}@ex.com`, status: "ACTIVE" });
        const oid = `${TAG}-329`;
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 2, lineQuantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 2, lineQuantity: 2 }]);
        expect(takenBack()).toEqual([2, -2]);
    });

    it("a test order fully refunded with restock before its paid webhook gives nothing back, even on redelivery", async () => {
        const e = await makeOnSaleEnrollment({ email: `rs19a-${TAG}@ex.com`, status: "ACTIVE" });
        const oid = `${TAG}-329a`;
        const lines = [{ variantId: e.variantId, quantity: 2, lineQuantity: 2 }];
        await refund(oid, lines);
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }]);
        await refund(oid, lines);
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }]);
        expect(takenBack()).toEqual([]);
    });

    it("a test order partly refunded before its paid webhook gives back only the seats still out", async () => {
        const e = await makeOnSaleEnrollment({ email: `rs19b-${TAG}@ex.com`, status: "ACTIVE" });
        const oid = `${TAG}-329b`;
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 2 }]);
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 2 }], `${oid}-r2`);
        expect(takenBack()).toEqual([1, -1]);
    });

    // The stock writer drops a raise owed after the sale ends (programStock.test.ts); here the give-back is still claimed once.
    it("a test order on a program whose sale has ended claims its give-back once, and a later restocked refund takes the seats back", async () => {
        const e = await makeOnSaleEnrollment({ email: `rs19c-${TAG}@ex.com`, status: "ACTIVE" });
        await prisma.program.update({ where: { id: e.programId }, data: { saleEndedAt: new Date() } });
        const oid = `${TAG}-329c`;
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }]);
        await returnTestOrderStock(oid, [{ variantId: e.variantId, quantity: 2 }]);
        expect(adjustInventory.mock.calls.map(([, delta, , opts]) => [delta, opts])).toEqual([[2, { deferred: true }]]);
        expect(await prisma.testOrderStockReturn.findMany({ where: { programId: e.programId }, select: { orderLegacyId: true } })).toEqual([{ orderLegacyId: oid }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 2, lineQuantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 2, lineQuantity: 2 }]);
        expect(takenBack()).toEqual([2, -2]);
    });

    it("one refund restocking a recorded and an unrecorded program settles each once, on its own program", async () => {
        const oid = `${TAG}-329d`;
        const recorded = await makeOnSaleEnrollment({ email: `rs19d-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const unrecorded = await makeOnSaleEnrollment({ email: `rs19e-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: `${TAG}-329e-paid` });
        await prisma.program.update({ where: { id: unrecorded.programId }, data: { saleEndedAt: new Date() } });
        orderLines.mockResolvedValue([
            { variantId: recorded.variantId, quantity: 1, currentQuantity: 1 },
            { variantId: unrecorded.variantId, quantity: 1, currentQuantity: 1 },
        ]);
        const lines = [
            { variantId: recorded.variantId, quantity: 1, lineQuantity: 1 },
            { variantId: unrecorded.variantId, quantity: 1, lineQuantity: 1 },
        ];
        expect(await refund(oid, lines)).toBe(true);
        await refund(oid, lines);
        const byProgram = adjustInventory.mock.calls.map(([program, delta]) => [program.id, delta]);
        expect(byProgram).toHaveLength(2);
        expect(byProgram).toEqual(expect.arrayContaining([[recorded.programId, -1], [unrecorded.programId, -1]]));
        expect(await statusOf(recorded.programId, recorded.personId)).toBe("ACTIVE");
        expect(await enrolled(unrecorded.programId)).toBe(1);
    });

    it("a redelivered refund naming a sibling keeps both and takes the seat back once", async () => {
        const oid = `${TAG}-323`;
        const e = await makeOnSaleEnrollment({ email: `rs13-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const kidId = await addSibling(e, oid);
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 1, currentQuantity: 1 }, { variantId: e.variantId, quantity: 1, currentQuantity: 1 }]);
        const lines = [{ variantId: e.variantId, quantity: 1, lineQuantity: 1, personIds: [kidId] }];
        await refund(oid, lines);
        await refund(oid, lines);
        expect(await statusOf(e.programId, kidId)).toBe("ACTIVE");
        expect(await enrolled(e.programId)).toBe(2);
        expect(takenBack()).toEqual([-1]);
    });

    it("a redelivered partial refund takes its seat back once; a second refund takes its own", async () => {
        const oid = `${TAG}-324`;
        const e = await makeOnSaleEnrollment({ email: `rs14-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await addSibling(e, oid);
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 2, currentQuantity: 2 }]);
        const lines = [{ variantId: e.variantId, quantity: 1, lineQuantity: 2 }];
        await Promise.all([refund(oid, lines), refund(oid, lines)]);
        await refund(oid, lines);
        expect(takenBack()).toEqual([-1]);
        await refund(oid, lines, `${oid}-r2`);
        expect(takenBack()).toEqual([-1, -1]);
        expect(await enrolled(e.programId)).toBe(2);
    });


    it("a restocked refund keeps the enrollment, flags it, keeps the seat off sale, and is idempotent", async () => {
        const oid = `${TAG}-310`;
        const e = await makeOnSaleEnrollment({ email: `rs1-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 1, currentQuantity: 1 }]);
        const lines = [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }];
        expect(await refund(oid, lines)).toBe(true);
        await refund(oid, lines);
        expect(await statusOf(e.programId, e.personId)).toBe("ACTIVE");
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", programId: e.programId, personId: e.personId } })).toBe(1);
        expect(await prisma.auditLog.count({ where: { actorSystem: "webhook:shopify-refund", tableName: "ProgramParticipant", secondaryAffectedEntity: e.programId } })).toBe(0);
        expect(takenBack()).toEqual([-1]);
    });

    it("a restocked refund on a withdrawn paid place records the refund on the row and keeps it; the restock stands", async () => {
        const oid = `${TAG}-330`;
        const e = await makeOnSaleEnrollment({ email: `rs20-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await fixtureClient.programParticipant.update({
            where: { programId_personId: { programId: e.programId, personId: e.personId } },
            data: { status: "WITHDRAWN", endedAt: new Date() },
        });
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 1, currentQuantity: 1 }]);
        expect(await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }])).toBe(true);
        const row = await prisma.programParticipant.findUnique({ where: { programId_personId: { programId: e.programId, personId: e.personId } } });
        expect(row?.status).toBe("WITHDRAWN");
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", programId: e.programId, personId: e.personId } })).toBe(1);
        expect(await prisma.auditLog.count({ where: { actorSystem: "webhook:shopify-refund", tableName: "ProgramParticipant", action: "EDIT", secondaryAffectedEntity: e.programId } })).toBe(1);
        expect(takenBack()).toEqual([]);
    });

    it("a restocked refund on a withdrawn place whose withdrawal already returned the seat takes the extra unit back", async () => {
        const oid = `${TAG}-331`;
        const e = await makeOnSaleEnrollment({ email: `rs21-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await fixtureClient.programParticipant.update({
            where: { programId_personId: { programId: e.programId, personId: e.personId } },
            data: { status: "WITHDRAWN", endedAt: new Date(), seatTakenWithoutSaleAt: new Date() },
        });
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 1, currentQuantity: 1 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        expect(await enrolled(e.programId)).toBe(1);
        expect(takenBack()).toEqual([-1]);
    });

    it("a refund without restock only flags; the enrollment stays", async () => {
        const oid = `${TAG}-311`;
        const e = await makeOnSaleEnrollment({ email: `rs2-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await refund(oid, []);
        expect(await enrolled(e.programId)).toBe(1);
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", programId: e.programId } })).toBe(1);
    });

    it("a restock of another variant leaves the enrollment", async () => {
        const oid = `${TAG}-312`;
        const e = await makeOnSaleEnrollment({ email: `rs3-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await refund(oid, [{ variantId: "some-other-variant", quantity: 1, lineQuantity: 1 }]);
        expect(await enrolled(e.programId)).toBe(1);
        expect(takenBack()).toEqual([]);
    });

    it("one line of 2 seats fully restocked: both children kept, both flagged, both seats taken back", async () => {
        const oid = `${TAG}-313`;
        const e = await makeOnSaleEnrollment({ email: `rs4-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const kidId = await addSibling(e, oid);
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 2, currentQuantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 2, lineQuantity: 2 }]);
        const flagged = await prisma.paymentException.findMany({ where: { kind: "REFUND", shopifyOrderId: oid }, select: { personId: true } });
        expect(flagged.map((f) => f.personId).sort()).toEqual([e.personId, kidId].sort());
        expect(await enrolled(e.programId)).toBe(2);
        expect(takenBack()).toEqual([-2]);
    });

    it("sibling lines, one restocked: the child that line names is kept and the seat taken back", async () => {
        const oid = `${TAG}-318`;
        const e = await makeOnSaleEnrollment({ email: `rs9-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const kidId = await addSibling(e, oid);
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 1, currentQuantity: 1 }, { variantId: e.variantId, quantity: 1, currentQuantity: 1 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1, personIds: [kidId] }]);
        expect(await statusOf(e.programId, kidId)).toBe("ACTIVE");
        expect(await enrolled(e.programId)).toBe(2);
        expect(takenBack()).toEqual([-1]);
    });

    it("a partial restock with no child named removes nobody and takes the seat back off sale", async () => {
        const oid = `${TAG}-314`;
        const e = await makeOnSaleEnrollment({ email: `rs5-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await addSibling(e, oid);
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 2, currentQuantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 2 }]);
        expect(await enrolled(e.programId)).toBe(2);
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", shopifyOrderId: oid } })).toBe(2);
        expect(takenBack()).toEqual([-1]);
    });

    it("an order the mirror hasn't synced yet: nobody removed, the restocked seat taken back", async () => {
        const oid = `${TAG}-319`;
        const e = await makeOnSaleEnrollment({ email: `rs10-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        expect(await enrolled(e.programId)).toBe(1);
        expect(takenBack()).toEqual([-1]);
    });

    it("a restocked claimant-variant refund is flag-only: nobody removed, no stock change", async () => {
        const oid = `${TAG}-321`;
        const e = await makeOnSaleEnrollment({ email: `rs11-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const claimant = `claimant-${e.variantId}`;
        await prisma.program.update({ where: { id: e.programId }, data: { claimantShopifyVariantId: claimant } });
        orderLines.mockResolvedValue([{ variantId: claimant, quantity: 1, currentQuantity: 1 }]);
        await refund(oid, [{ variantId: claimant, quantity: 1, lineQuantity: 1, personIds: [e.personId] }]);
        expect(await enrolled(e.programId)).toBe(1);
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", shopifyOrderId: oid } })).toBe(1);
        expect(takenBack()).toEqual([]);
    });

    it("a public seat and a claimant seat, only the public line restocked: nobody removed, the seat taken back", async () => {
        const oid = `${TAG}-322`;
        const e = await makeOnSaleEnrollment({ email: `rs12-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await addSibling(e, oid);
        const claimant = `claimant-${e.variantId}`;
        await prisma.program.update({ where: { id: e.programId }, data: { claimantShopifyVariantId: claimant } });
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 1, currentQuantity: 1 }, { variantId: claimant, quantity: 1, currentQuantity: 1 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        expect(await enrolled(e.programId)).toBe(2);
        expect(takenBack()).toEqual([-1]);
    });

    it("one child on an order that bought 2 seats: restocking 1 keeps the child who paid", async () => {
        const oid = `${TAG}-316`;
        const e = await makeOnSaleEnrollment({ email: `rs7-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 2, currentQuantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 2 }]);
        expect(await enrolled(e.programId)).toBe(1);
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", shopifyOrderId: oid } })).toBe(1);
    });

    it("siblings on one order, one withdrew: an unnamed partial restock keeps both and takes the seat back", async () => {
        const oid = `${TAG}-317`;
        const e = await makeOnSaleEnrollment({ email: `rs8-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const kidId = await addSibling(e, oid);
        await fixtureClient.programParticipant.update({
            where: { programId_personId: { programId: e.programId, personId: kidId } },
            data: { status: "WITHDRAWN", endedAt: new Date() },
        });
        orderLines.mockResolvedValue([{ variantId: e.variantId, quantity: 2, currentQuantity: 2 }]);
        await refund(oid, [{ variantId: e.variantId, quantity: 1, lineQuantity: 2 }]);
        expect(await statusOf(e.programId, e.personId)).toBe("ACTIVE");
        expect(await statusOf(e.programId, kidId)).toBe("WITHDRAWN");
        expect(takenBack()).toEqual([-1]);
    });

    it("a restocked cancellation is not a refund: flags only", async () => {
        const oid = `${TAG}-315`;
        const e = await makeOnSaleEnrollment({ email: `rs6-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await raiseReversalByOrderId(oid, "CANCELLED", [{ variantId: e.variantId, quantity: 1, lineQuantity: 1 }]);
        expect(await enrolled(e.programId)).toBe(1);
    });
});

describe("daily reversal pass, multi-person order", () => {
    it("raises REFUND for every person on the order", async () => {
        const oid = `${TAG}-320`;
        const e = await makeProgramEnrollment({ email: `dp1-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        const kid = await fixtureClient.person.create({ data: { name: `Kid ${TAG} ${oid}`, householdId: e.householdId } });
        await fixtureClient.programParticipant.create({ data: { programId: e.programId, personId: kid.id, status: "ACTIVE", shopifyOrderId: oid } });
        await spendFixtureSeat(e.programId, kid.id, oid);
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, financialStatus: "REFUNDED", totalRefundedCents: 5000 })]);
        await runReconcile();
        await runReconcile();
        expect(await prisma.paymentException.count({ where: { kind: "REFUND", shopifyOrderId: oid } })).toBe(2);
        expect(await prisma.programParticipant.count({ where: { programId: e.programId } })).toBe(2);
    });
});

describe("a resolved exception and the next day's pass", () => {
    const resolve = (where: { shopifyOrderId: string; kind: "REFUND" | "CHARGEBACK" | "CANCELLED" | "AMOUNT_MISMATCH" | "DISCOUNT_UNAUTHORIZED" }) =>
        prisma.paymentException.updateMany({ where, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionNote: "Board: child keeps the place" } });
    const row = (shopifyOrderId: string, kind: "REFUND" | "CHARGEBACK" | "AMOUNT_MISMATCH" | "DISCOUNT_UNAUTHORIZED") =>
        prisma.paymentException.findFirstOrThrow({ where: { shopifyOrderId, kind } });
    const expectStillResolved = (ex: { status: string; resolutionNote: string | null }) => {
        expect(ex.status).toBe("RESOLVED");
        expect(ex.resolutionNote).toBe("Board: child keeps the place");
    };
    const partialRefund = (legacyId: string, totalRefundedCents: number) => order({ legacyId, financialStatus: "PARTIALLY_REFUNDED", totalRefundedCents });

    it("keeps a resolved partial refund resolved, note and all, day after day", async () => {
        const oid = `${TAG}-700`;
        await makeProgramEnrollment({ email: `reso-keep-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 500)]);
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "REFUND" });

        await runReconcile();
        await runReconcile();
        expectStillResolved(await row(oid, "REFUND"));
    });

    it("keeps it resolved after the child withdraws", async () => {
        const oid = `${TAG}-701`;
        const { programId, personId } = await makeProgramEnrollment({ email: `reso-wd-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 500)]);
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "REFUND" });
        await fixtureClient.programParticipant.update({ where: { programId_personId: { programId, personId } }, data: { status: "WITHDRAWN" } });

        await runReconcile();
        expectStillResolved(await row(oid, "REFUND"));
    });

    it("reopens on a further refund, and a later pass leaves the reopened row alone", async () => {
        const oid = `${TAG}-702`;
        await makeProgramEnrollment({ email: `reso-more-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 500)]);
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "REFUND" });

        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 800)]);
        await runReconcile();
        const reopened = await row(oid, "REFUND");
        expect(reopened.status).toBe("OPEN");
        expect(reopened.resolutionNote).toBeNull();

        await resolve({ shopifyOrderId: oid, kind: "REFUND" });
        await runReconcile();
        expectStillResolved(await row(oid, "REFUND"));
    });

    it("counts a refund seen while the row was open as covered by its resolution", async () => {
        const oid = `${TAG}-703`;
        await makeProgramEnrollment({ email: `reso-open-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 500)]);
        await runReconcile();
        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 800)]);
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "REFUND" });

        await runReconcile();
        expectStillResolved(await row(oid, "REFUND"));
    });

    it("reopens a resolved chargeback on a new dispute, not on the same one", async () => {
        const oid = `${TAG}-704`;
        const { processId } = await makeApplicant({ email: `reso-cb-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        const o = order({ legacyId: oid });
        ordersByLegacyIds.mockResolvedValue([o]);
        orderDisputeCounts.mockResolvedValue(new Map([[o.orderGid, 1]]));
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "CHARGEBACK" });

        await runReconcile();
        expectStillResolved(await row(oid, "CHARGEBACK"));

        orderDisputeCounts.mockResolvedValue(new Map([[o.orderGid, 2]]));
        await runReconcile();
        const reopened = await row(oid, "CHARGEBACK");
        expect(reopened.status).toBe("OPEN");
        expect(reopened.processId).toBe(processId);
    });

    it("does not reopen on a webhook redelivery; the next pass reopens on the further refund it carried", async () => {
        const oid = `${TAG}-705`;
        await makeProgramEnrollment({ email: `reso-hook-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 500)]);
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "REFUND" });

        await raiseReversalByOrderId(oid, "REFUND");
        expectStillResolved(await row(oid, "REFUND"));

        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 800)]);
        await runReconcile();
        expect((await row(oid, "REFUND")).status).toBe("OPEN");
    });

    it("keeps a row resolved before evidence was stored resolved, then reopens on a further refund", async () => {
        const oid = `${TAG}-706`;
        const { programId, personId } = await makeProgramEnrollment({ email: `reso-old-${TAG}@ex.com`, status: "ACTIVE", shopifyOrderId: oid });
        await prisma.paymentException.create({
            data: { kind: "REFUND", shopifyOrderId: oid, programId, personId, status: "RESOLVED", resolvedAt: new Date(), resolutionNote: "Board: child keeps the place" },
        });
        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 500)]);

        await runReconcile();
        expectStillResolved(await row(oid, "REFUND"));

        ordersByLegacyIds.mockResolvedValue([partialRefund(oid, 800)]);
        await runReconcile();
        expect((await row(oid, "REFUND")).status).toBe("OPEN");
    });

    it("keeps a resolved under-seated mismatch resolved until the seat count changes", async () => {
        const oid = `${TAG}-707`;
        const email = `reso-seats-${TAG}@ex.com`;
        const { householdId, personId, programId, variantId } = await makeProgramEnrollment({ email, status: "ACTIVE", shopifyOrderId: oid });
        for (const n of [1, 2]) {
            const sib = await fixtureClient.person.create({ data: { name: `Sib ${n} ${email}`, householdId } });
            await fixtureClient.programParticipant.create({ data: { programId, personId: sib.id, status: "ACTIVE", shopifyOrderId: oid } });
            await spendFixtureSeat(programId, sib.id, oid);
        }
        const o = order({ legacyId: oid });
        const seats = (currentQuantity: number): IncomeMirrorLineRow[] => [{ orderGid: o.orderGid, variantId, title: null, sku: null, quantity: 3, currentQuantity, priceCents: 5000, discountCents: 0 }];
        ordersByLegacyIds.mockResolvedValue([o]);
        incomeOrderLines.mockResolvedValue(seats(2));
        await runReconcile();
        expect((await row(oid, "AMOUNT_MISMATCH")).personId).toBe(personId);
        await resolve({ shopifyOrderId: oid, kind: "AMOUNT_MISMATCH" });

        await runReconcile();
        expectStillResolved(await row(oid, "AMOUNT_MISMATCH"));

        incomeOrderLines.mockResolvedValue(seats(1));
        await runReconcile();
        expect((await row(oid, "AMOUNT_MISMATCH")).status).toBe("OPEN");
    });

    it("keeps a resolved dropped-membership-item mismatch resolved", async () => {
        const oid = `${TAG}-708`;
        await makeApplicant({ email: `reso-item-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        const o = order({ legacyId: oid });
        ordersByLegacyIds.mockResolvedValue([o]);
        incomeOrderLines.mockResolvedValue([{ orderGid: o.orderGid, variantId: MEMBERSHIP_VARIANT, title: null, sku: null, quantity: 1, currentQuantity: 0, priceCents: 5000, discountCents: 0 }]);
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "AMOUNT_MISMATCH" });

        await runReconcile();
        expectStillResolved(await row(oid, "AMOUNT_MISMATCH"));
    });

    it("reopens a resolved order when a person tracks it, but not when a pass sees it again", async () => {
        const oid = `${TAG}-710`;
        await prisma.paymentException.create({
            data: { kind: "UNMATCHED_ORDER", shopifyOrderId: oid, status: "RESOLVED", claimedById: 1, claimedAt: new Date(), resolvedAt: new Date(), resolutionNote: "Board: child keeps the place" },
        });
        expect(await recordPaymentException(prisma, "UNMATCHED_ORDER", { shopifyOrderId: oid })).toBeNull();

        const notice = await recordPaymentException(prisma, "UNMATCHED_ORDER", { shopifyOrderId: oid, reopen: true });
        expect(notice?.kind).toBe("UNMATCHED_ORDER");
        expect(await prisma.paymentException.findFirstOrThrow({ where: { shopifyOrderId: oid } })).toMatchObject({ status: "OPEN", claimedById: null, claimedAt: null });
    });

    it("sends one notice when two raises reopen the same row together", async () => {
        const oid = `${TAG}-711`;
        await prisma.paymentException.create({
            data: { kind: "REFUND", shopifyOrderId: oid, status: "RESOLVED", resolvedAt: new Date(), evidence: "refunded=500" },
        });
        const notices = await Promise.all([1, 2].map(() => recordPaymentException(prisma, "REFUND", { shopifyOrderId: oid, evidence: "refunded=800" })));
        expect(notices.filter(Boolean)).toHaveLength(1);
    });

    it("keeps a resolved volunteer-code flag on an activated order resolved", async () => {
        const oid = `${TAG}-709`;
        await makeApplicant({ email: `reso-code-${TAG}@ex.com`, status: "ACTIVE", paid: true, shopifyOrderId: oid });
        const o = order({ legacyId: oid, totalCents: 2000, discountCents: 3000, discountCodes: [VOLUNTEER_CODE] });
        ordersByLegacyIds.mockResolvedValue([o]);
        incomeOrderLines.mockResolvedValue([{ orderGid: o.orderGid, variantId: MEMBERSHIP_VARIANT, title: null, sku: null, quantity: 1, currentQuantity: 1, priceCents: 2000, discountCents: 3000 }]);
        await runReconcile();
        await resolve({ shopifyOrderId: oid, kind: "DISCOUNT_UNAUTHORIZED" });

        await runReconcile();
        expectStillResolved(await row(oid, "DISCOUNT_UNAUTHORIZED"));
    });
});

describe("a full store refund on a denied household's paid application records itself", () => {
    const proc = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id }, select: { status: true, paidAt: true, archivedFromStatus: true } });
    /** A recorded refund closes a denied household's application, to reopen at the step the refund leaves it in. */
    const closedAt = (landsIn: string) => ({ status: "ARCHIVED", paidAt: null, archivedFromStatus: landsIn });
    /** The red refund-owed count's predicate, for this one application. */
    const owed = (id: number) => prisma.orgMembershipProcess.count({ where: { AND: [refundableApplication.where, { id, orgMembership: { status: "DENIED" } }] } });
    const problems = (processId: number) =>
        prisma.paymentException.findMany({ where: { processId }, select: { kind: true, status: true, resolvedById: true, resolutionNote: true } });
    const settled = [{ kind: "REFUND", status: "RESOLVED", resolvedById: null, resolutionNote: expect.stringContaining("denied") }];
    const refundAudits = (id: number) =>
        prisma.auditLog.count({ where: { tableName: "OrgMembershipProcess", affectedEntityId: id, actorSystem: "webhook:shopify-refund", newData: { path: ["refundRecorded"], equals: true } } });
    const FULL = { financialStatus: "REFUNDED", totalRefundedCents: 5000 } as const;
    const PARTIAL = { financialStatus: "PARTIALLY_REFUNDED", totalRefundedCents: 1000 } as const;
    const deniedPaid = (n: string, status: "PENDING_BG_CLEARANCE" | "PENDING_BG_REVIEW" | "BLOCKED" = "PENDING_BG_CLEARANCE") =>
        makeApplicant({ email: `dr${n}-${TAG}@ex.com`, status, household: "DENIED", paid: true, shopifyOrderId: `${TAG}-${n}` });

    it("the refunds webhook clears the payment on a full refund, closes the application and leaves nothing for the Board", async () => {
        const oid = `${TAG}-900`;
        const { processId } = await deniedPaid("900");
        expect(await owed(processId)).toBe(1);
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, ...FULL })]);

        expect(await raiseReversalByOrderId(oid, "REFUND", [], `${oid}-r1`)).toBe(true);
        expect(await proc(processId)).toEqual(closedAt("PENDING_PAYMENT"));
        expect(await owed(processId)).toBe(0);
        expect(await problems(processId)).toEqual(settled);
        expect(await refundAudits(processId)).toBe(1);

        // A redelivery changes nothing.
        await raiseReversalByOrderId(oid, "REFUND", [], `${oid}-r1`);
        expect(await problems(processId)).toEqual(settled);
        expect(await refundAudits(processId)).toBe(1);
    });

    it("the refunds webhook keeps the payment on a partial refund and raises it for the Board", async () => {
        const oid = `${TAG}-907`;
        const { processId } = await deniedPaid("907");
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, ...PARTIAL })]);

        await raiseReversalByOrderId(oid, "REFUND", [], `${oid}-r1`);
        expect((await proc(processId)).paidAt).not.toBeNull();
        expect(await owed(processId)).toBe(1);
        expect(await problems(processId)).toEqual([{ kind: "REFUND", status: "OPEN", resolvedById: null, resolutionNote: null }]);
        expect(await refundAudits(processId)).toBe(0);
    });

    it("a full refund the mirror does not show yet is raised, then the daily pass records it and resolves the problem", async () => {
        const oid = `${TAG}-908`;
        const { processId } = await deniedPaid("908");
        ordersByLegacyIds.mockResolvedValue([]);

        await raiseReversalByOrderId(oid, "REFUND", [], `${oid}-r1`);
        expect((await proc(processId)).paidAt).not.toBeNull();
        expect(await prisma.paymentException.count({ where: { processId, status: "OPEN" } })).toBe(1);

        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, ...FULL })]);
        await runReconcile();
        expect(await proc(processId)).toEqual(closedAt("PENDING_PAYMENT"));
        expect(await problems(processId)).toEqual(settled);
    });

    it.each([
        ["", "901", "PENDING_BG_CLEARANCE", "PENDING_PAYMENT"],
        [" on a BLOCKED application", "903", "BLOCKED", "BLOCKED"],
        [" while the check is in review", "906", "PENDING_BG_REVIEW", "PENDING_BG_REVIEW"],
    ] as const)("the daily pass records a full refund%s the webhook never delivered", async (_label, n, status, landsIn) => {
        const { processId } = await deniedPaid(n, status);
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: `${TAG}-${n}`, ...FULL })]);

        await runReconcile();
        expect(await proc(processId)).toEqual(closedAt(landsIn));
        expect(await owed(processId)).toBe(0);
        expect(await problems(processId)).toEqual(settled);

        await runReconcile();
        expect(await problems(processId)).toEqual(settled);
        expect(await refundAudits(processId)).toBe(1);
    });

    it.each([
        ["", "902", "PENDING_BG_CLEARANCE"],
        [" while the check is in review", "909", "PENDING_BG_REVIEW"],
        [" on a BLOCKED application", "910", "BLOCKED"],
    ] as const)("the daily pass keeps the payment on a partial refund%s and raises it for the Board", async (_label, n, status) => {
        const { processId } = await deniedPaid(n, status);
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: `${TAG}-${n}`, ...PARTIAL })]);

        await runReconcile();
        expect((await proc(processId)).paidAt).not.toBeNull();
        expect(await owed(processId)).toBe(1);
        expect(await problems(processId)).toEqual([{ kind: "REFUND", status: "OPEN", resolvedById: null, resolutionNote: null }]);
        expect(await refundAudits(processId)).toBe(0);

        await runReconcile();
        expect(await prisma.paymentException.count({ where: { processId } })).toBe(1);
    });

    it("a partial return the mirror shows refunding more than its after-returns total keeps the payment", async () => {
        const { processId } = await deniedPaid("911");
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: `${TAG}-911`, financialStatus: "PARTIALLY_REFUNDED", totalCents: 2000, totalRefundedCents: 2500 })]);

        await runReconcile();
        expect((await proc(processId)).paidAt).not.toBeNull();
        expect(await owed(processId)).toBe(1);
    });

    it("a refund on a household that is not denied keeps the payment and is raised for the Board", async () => {
        const oid = `${TAG}-904`;
        const { processId } = await makeApplicant({ email: `dr904-${TAG}@ex.com`, status: "PENDING_BG_CLEARANCE", paid: true, shopifyOrderId: oid });
        ordersByLegacyIds.mockResolvedValue([order({ legacyId: oid, ...FULL })]);

        await raiseReversalByOrderId(oid, "REFUND", [], `${oid}-r1`);
        expect((await proc(processId)).paidAt).not.toBeNull();
        expect(await prisma.paymentException.findMany({ where: { processId }, select: { kind: true, status: true, severity: true } }))
            .toEqual([{ kind: "REFUND", status: "OPEN", severity: "CRITICAL" }]);

        await runReconcile();
        expect((await proc(processId)).paidAt).not.toBeNull();
        expect(await prisma.paymentException.count({ where: { processId, status: "OPEN" } })).toBe(1);
        expect(await refundAudits(processId)).toBe(0);
    });

    it("a cancellation on a denied household stays with the Board", async () => {
        const oid = `${TAG}-905`;
        const { processId } = await deniedPaid("905");

        await raiseReversalByOrderId(oid, "CANCELLED");
        expect((await proc(processId)).paidAt).not.toBeNull();
        expect(await owed(processId)).toBe(1);
        expect(await prisma.paymentException.findMany({ where: { processId }, select: { kind: true, status: true } })).toEqual([{ kind: "CANCELLED", status: "OPEN" }]);
    });
});

describe("running the check again", () => {
    /** Three orders to act on: a missed membership payment, a missed program payment, and a second payment on a settled application. */
    async function missedOrders(n: number) {
        const member = await makeApplicant({ email: `again-mem-${n}-${TAG}@example.com`, status: "PENDING_PAYMENT", bgCleared: true });
        const settled = await makeApplicant({ email: `again-dup-${n}-${TAG}@example.com`, status: "ACTIVE", bgCleared: true, paid: true, shopifyOrderId: `${TAG}-${n}0` });
        const { programId, personId, variantId } = await makeProgramEnrollment({ email: `again-prg-${n}-${TAG}@example.com`, status: "PENDING" });
        const [memberOrder, programOrder, secondOrder] = [1, 2, 3].map((i) => `${TAG}-${n}${i}`);
        const orders = [
            order({ legacyId: memberOrder, noteAttributes: attrs({ Membership_Process_ID: String(member.processId) }) }),
            order({ legacyId: programOrder, noteAttributes: await signedAttrs(programId, String(personId)) }),
            order({ legacyId: secondOrder, noteAttributes: attrs({ Membership_Process_ID: String(settled.processId) }) }),
        ];
        // Each order still carries what it paid for: the program's seat, or the membership.
        const boughtVariant = (orderGid: string) => (orderGid === orders[1].orderGid ? variantId : MEMBERSHIP_VARIANT);
        orderLines.mockImplementation(async (orderGid: string) => [{ variantId: boughtVariant(orderGid), quantity: 1, currentQuantity: 1 }]);
        incomeOrderLines.mockImplementation(async (gids: string[]): Promise<IncomeMirrorLineRow[]> => gids.map((orderGid) => ({
            orderGid, variantId: boughtVariant(orderGid), title: null, sku: null, quantity: 1, currentQuantity: 1, priceCents: 5000, discountCents: 0,
        })));
        const processIds = [member.processId, settled.processId];
        const emailsBefore = await prisma.emailOutbox.count();

        /** Everything a pass can write for these orders. */
        const applied = async () => ({
            applications: await prisma.orgMembershipProcess.findMany({ where: { id: { in: processIds } }, orderBy: { id: "asc" }, select: { status: true, paidAt: true, activatedAt: true, shopifyOrderId: true } }),
            membership: await prisma.orgMembership.findUnique({ where: { id: member.membershipId }, select: { status: true } }),
            places: await prisma.programParticipant.findMany({ where: { programId }, select: { status: true, shopifyOrderId: true } }),
            seats: await prisma.programOrderSeat.count({ where: { programId } }),
            payments: await prisma.membershipPayment.findMany({ where: { processId: { in: processIds } }, orderBy: { id: "asc" }, select: { shopifyOrderId: true, paying: true } }),
            problems: await prisma.paymentException.findMany({ where: { shopifyOrderId: { in: [memberOrder, programOrder, secondOrder] } }, select: { kind: true, status: true, shopifyOrderId: true } }),
            audits: await prisma.auditLog.count({
                where: { OR: [
                    { tableName: "OrgMembershipProcess", affectedEntityId: { in: processIds } },
                    { tableName: "OrgMembership", affectedEntityId: member.membershipId },
                    { tableName: "ProgramParticipant", affectedEntityId: personId, secondaryAffectedEntity: programId },
                ] },
            }),
            emails: (await prisma.emailOutbox.count()) - emailsBefore,
            stockChanges: adjustInventory.mock.calls.length,
        });
        const appliedOnce = {
            applications: [{ status: "ACTIVE", shopifyOrderId: memberOrder }, { status: "ACTIVE", shopifyOrderId: `${TAG}-${n}0` }],
            membership: { status: "ACTIVE" },
            places: [{ status: "ACTIVE", shopifyOrderId: programOrder }],
            seats: 1,
            payments: [{ shopifyOrderId: memberOrder, paying: true }, { shopifyOrderId: secondOrder, paying: false }],
            problems: [{ kind: "DUPLICATE_MEMBERSHIP_PAYMENT", status: "OPEN", shopifyOrderId: secondOrder }],
        };
        return { orders, applied, appliedOnce };
    }

    it("after a pass that crashed partway, applies nothing twice", async () => {
        const { orders, applied, appliedOnce } = await missedOrders(95);
        ordersSyncedAfter.mockResolvedValue(orders);
        ordersByLegacyIds.mockRejectedValueOnce(new Error("mirror connection lost"));

        await expect(runReconcile()).rejects.toThrow("mirror connection lost");
        const afterCrash = await applied();
        expect(afterCrash).toMatchObject(appliedOnce);
        // The crash left the cursor where it was, so the rerun reads the same orders.
        expect((await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 } })).shopifyReconcileCursorAt).toBeNull();

        ordersByLegacyIds.mockResolvedValue(orders);
        for (let run = 0; run < 2; run++) {
            expect((await runReconcile()).ordersScanned).toBe(orders.length);
            expect(await applied()).toEqual(afterCrash);
        }
    });

    it("on the same copy of the store's orders, and on a rebuilt copy, applies nothing twice", async () => {
        const { orders, applied, appliedOnce } = await missedOrders(96);
        ordersSyncedAfter.mockResolvedValue(orders);
        ordersByLegacyIds.mockResolvedValue(orders);

        await runReconcile();
        const once = await applied();
        expect(once).toMatchObject(appliedOnce);

        await runReconcile();
        expect(await applied()).toEqual(once);

        const rebuilt = orders.map((o) => ({ ...o, lastSyncedAt: new Date(), updatedAt: new Date() })).reverse();
        ordersSyncedAfter.mockResolvedValue(rebuilt);
        ordersByLegacyIds.mockResolvedValue(rebuilt);
        await runReconcile();
        expect(await applied()).toEqual(once);
    });
});
