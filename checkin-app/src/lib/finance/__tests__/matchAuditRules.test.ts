import { adminComp, auditOrders, enrollmentBucket, membershipBucket, newestCreates, programsByVariant } from "@/lib/finance/rules/matchAudit";
import { MEMBERSHIP_BOUGHT_OUTSIDE_APP, membershipExplanationIn } from "@/lib/finance/reconcile/rules/membership";
import { explain, type Cause } from "@/lib/finance/reconcile/reasons";
import type { MirrorAuditOrder } from "@/lib/shopifyRead/client";

const mirrored = { inMirror: new Set(["500", "501"]), reversedIds: new Set(["501"]), minReal: BigInt(100) };
const enrolled = { personId: 1, programId: 2, shopifyOrderId: null, wasOrgMemberAtApproval: null, enrollmentBasis: null };

it("buckets a recorded order by what the mirror shows", () => {
    const bucket = (shopifyOrderId: string) => membershipBucket({ shopifyOrderId, manualPaymentById: null }, mirrored, false);
    expect(["500", "501", "99", "777"].map(bucket)).toEqual(["ORDER_MATCHED", "ORDER_REVERSED", "PRE_MIRROR", "ORDER_NOT_IN_MIRROR"]);
});

it("an open payment problem covers a gap and never a matched row", () => {
    expect(membershipBucket({ shopifyOrderId: "777", manualPaymentById: null }, mirrored, true)).toBe("TRACKED_EXCEPTION");
    expect(membershipBucket({ shopifyOrderId: "500", manualPaymentById: null }, mirrored, true)).toBe("ORDER_MATCHED");
    expect(enrollmentBucket(enrolled, mirrored, false, true)).toBe("TRACKED_EXCEPTION");
    expect(enrollmentBucket({ ...enrolled, enrollmentBasis: "OUTSIDE_PAYMENT" }, mirrored, false, true)).toBe("PAID_OUTSIDE_STORE");
});

it("reads an admin comp from the newest CREATE row only", () => {
    const row = (actorId: number, status: string) => ({ affectedEntityId: 1, secondaryAffectedEntity: 2, actorId, newData: { status } });
    expect(adminComp(enrolled, newestCreates([row(7, "ACTIVE"), row(6, "PENDING")]))).toEqual({ actorId: 7, status: "ACTIVE" });
    expect(adminComp(enrolled, newestCreates([row(6, "PENDING"), row(7, "ACTIVE")]))).toBeUndefined();
    expect(adminComp({ ...enrolled, enrollmentBasis: "COMP" }, newestCreates([row(7, "ACTIVE")]))).toBeUndefined();
});

it("takes a member approval over any basis, and a comp only when nothing else explains the place", () => {
    expect(enrollmentBucket({ ...enrolled, wasOrgMemberAtApproval: false, enrollmentBasis: "COMP" }, mirrored, false, false)).toBe("SCHOLARSHIP_APPROVED");
    expect(enrollmentBucket({ ...enrolled, enrollmentBasis: "COMP" }, mirrored, false, false)).toBe("ADMIN_COMPED");
    expect(enrollmentBucket(enrolled, mirrored, true, false)).toBe("ADMIN_COMPED");
    expect(enrollmentBucket(enrolled, mirrored, false, false)).toBe("NO_PAYMENT_BASIS");
});

describe("auditOrders", () => {
    const programByVariant = programsByVariant([{ id: 5, name: "Robotics", shopifyVariantId: "p", claimantShopifyVariantId: "c" }]);
    const known = { membershipVariants: new Set(["m"]), programByVariant };
    const nothing = { claimedProcs: [], claimedEnrolls: [], trackedExceptions: [] };
    const order = (over: Partial<MirrorAuditOrder> = {}): MirrorAuditOrder => ({
        legacyId: "1", name: "#1", customerEmail: null, financialStatus: "PAID", totalCents: 100, totalRefundedCents: 0,
        cancelledAt: null, processedAt: null, discountCodes: [], matchedVariantIds: ["m", "p", "c"], ...over,
    });
    const audit = (o: MirrorAuditOrder, claims: Partial<Parameters<typeof auditOrders>[2]>) => {
        const [{ bucket, expected }] = auditOrders([o], known, { ...nothing, ...claims });
        return { bucket, expected };
    };
    const claimedProcs = [{ shopifyOrderId: "1" }];
    const claimedEnrolls = [{ shopifyOrderId: "1", programId: 5 }];

    it("lists what an unclaimed order bought, once per program, by whether it is paid", () => {
        const expected = ["membership", "program: Robotics"];
        expect(audit(order(), {})).toEqual({ bucket: "UNCLAIMED_PAID", expected });
        expect(audit(order({ financialStatus: "PENDING" }), {})).toEqual({ bucket: "UNCLAIMED_UNPAID", expected });
        expect(audit(order({ legacyId: null }), { claimedProcs, claimedEnrolls })).toEqual({ bucket: "UNCLAIMED_PAID", expected });
    });

    it("matches an order only when every half is claimed, and names the unclaimed half", () => {
        expect(audit(order(), { claimedProcs, claimedEnrolls })).toEqual({ bucket: "MATCHED", expected: ["membership", "program: Robotics"] });
        expect(audit(order(), { claimedProcs })).toEqual({ bucket: "UNCLAIMED_PAID", expected: ["program: Robotics"] });
        expect(audit(order(), { claimedProcs, claimedEnrolls: [{ shopifyOrderId: "1", programId: 6 }] })).toEqual({ bucket: "UNCLAIMED_PAID", expected: ["program: Robotics"] });
    });

    it("a payment problem covers its own half, and one naming neither half covers the order", () => {
        const tracked = (processId: number | null, programId: number | null) => ({ trackedExceptions: [{ shopifyOrderId: "1", processId, programId }] });
        expect(audit(order(), tracked(9, null))).toEqual({ bucket: "UNCLAIMED_PAID", expected: ["program: Robotics"] });
        expect(audit(order(), tracked(null, 5))).toEqual({ bucket: "UNCLAIMED_PAID", expected: ["membership"] });
        expect(audit(order(), tracked(9, 5)).bucket).toBe("TRACKED_EXCEPTION");
        expect(audit(order(), tracked(null, null)).bucket).toBe("TRACKED_EXCEPTION");
    });

    it("a problem about only the unclaimed membership leaves the order's program seats showing", () => {
        const tracked = (reason: string) => ({ trackedExceptions: [{ shopifyOrderId: "1", processId: null, programId: null, reason }] });
        expect(audit(order(), tracked(MEMBERSHIP_BOUGHT_OUTSIDE_APP))).toEqual({ bucket: "UNCLAIMED_PAID", expected: ["program: Robotics"] });
        expect(audit(order({ matchedVariantIds: ["m"] }), tracked(MEMBERSHIP_BOUGHT_OUTSIDE_APP)).bucket).toBe("TRACKED_EXCEPTION");
        expect(audit(order(), tracked(`${MEMBERSHIP_BOUGHT_OUTSIDE_APP} And the programs are unclear.`)).bucket).toBe("TRACKED_EXCEPTION");
    });

    const membershipCauses: Cause[] = [
        { cause: "membership_attr_unreadable" },
        { cause: "membership_process_missing", processId: 77 },
        { cause: "membership_several_pending", processIds: [11, 12] },
    ];
    it.each(membershipCauses)("a $cause problem naming no application covers only the order's membership", async (cause) => {
        const why = await explain(cause);
        const tracked = (reason: string | null) => ({ trackedExceptions: [{ shopifyOrderId: "1", processId: null, programId: null, reason }] });
        expect(audit(order(), tracked(why))).toEqual({ bucket: "UNCLAIMED_PAID", expected: ["program: Robotics"] });
        expect(audit(order({ matchedVariantIds: ["m"] }), tracked(why)).bucket).toBe("TRACKED_EXCEPTION");
        expect(audit(order(), tracked(`${why} And the programs are unclear.`)).bucket).toBe("TRACKED_EXCEPTION");
    });

    it.each(membershipCauses)("finds the $cause explanation alone and ahead of programs whose names hold numbers", async (cause) => {
        const why = await explain(cause);
        expect(membershipExplanationIn(why)).toBe(why);
        expect(membershipExplanationIn(`${why} The order could pay for 2 programs (Robotics #2, Chess #11).`)).toBe(why);
        expect(membershipExplanationIn(`Noted by hand: ${why}`)).toBeNull();
    });

    it.each([null, "tracked by hand"])("a problem naming nothing, with reason %p, still covers the whole order", (reason) => {
        expect(audit(order(), { trackedExceptions: [{ shopifyOrderId: "1", processId: null, programId: null, reason }] }).bucket).toBe("TRACKED_EXCEPTION");
    });
});
