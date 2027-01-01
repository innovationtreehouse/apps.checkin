import { normalizeAuditData } from "@/lib/auditPayload";
import { isPaid } from "@/lib/finance/reconcile/orderStatus";
import { MEMBERSHIP_BOUGHT_OUTSIDE_APP } from "@/lib/finance/reconcile/rules/membership";
import { programVariantIds } from "@/lib/programs/variants";
import type { MirrorAuditOrder } from "@/lib/shopifyRead/client";

export type OrderBucket =
    /** Claimed by a membership process or program enrollment. */
    | "MATCHED"
    /** Not claimed, but an open/acknowledged PaymentException already tracks it. */
    | "TRACKED_EXCEPTION"
    /** Money is in, variant says membership/program, nothing claims it. THE gap. */
    | "UNCLAIMED_PAID"
    /** Not (or no longer) paid — pending/authorized/refunded/cancelled and unclaimed. Informational. */
    | "UNCLAIMED_UNPAID";

export interface AuditOrderRow {
    bucket: OrderBucket;
    orderLegacyId: string | null;
    /** Shopify order name. */
    name: string | null;
    customerEmail: string | null;
    financialStatus: string | null;
    totalCents: number;
    /** Order-level coupon codes (mirror shop_order.discount_codes). [] when un-couponed
     *  or synced before the mirror carried codes. Shown on UNCLAIMED_PAID rows only — a coupon can explain a sub-fee total the
     *  auditor is eyeballing. Absence is NOT "no coupon" (see MirrorOrder.discountCodes). */
    discountCodes: string[];
    /** Which membership/program the variant match points at, e.g. "membership", "program: Robotics". */
    expected: string[];
}

export type MembershipBucket =
    | "ORDER_MATCHED"
    | "MANUAL_PAYMENT"
    | "ORDER_NOT_IN_MIRROR"
    | "PRE_MIRROR"
    | "ORDER_REVERSED"
    | "NO_PROCESS"
    | "NO_PAYMENT_BASIS"
    // Not claimed, but an open/acknowledged PaymentException already tracks it
    // (the Track button on the panel raises one) — parity with the order side.
    | "TRACKED_EXCEPTION";

export type EnrollmentBucket =
    | "ORDER_MATCHED"
    | "SCHOLARSHIP_APPROVED"
    | "ADMIN_COMPED"
    // Enrolled by hand by the Board or Finance for a payment made outside the store.
    | "PAID_OUTSIDE_STORE"
    | "ORDER_NOT_IN_MIRROR"
    | "PRE_MIRROR"
    | "ORDER_REVERSED"
    | "NO_PAYMENT_BASIS"
    | "TRACKED_EXCEPTION";

export interface AuditMembershipRow {
    bucket: MembershipBucket;
    /** Null only for NO_PROCESS rows, which have no process (they are keyed by membershipId). */
    processId: number | null;
    /** Set for NO_PROCESS rows (the OrgMembership id); null for process-derived rows. */
    membershipId: number | null;
    householdName: string | null;
    shopifyOrderId: string | null;
    /** Who recorded the payment, for the MANUAL_PAYMENT rows — the "what is in audit as manual" answer. */
    manualPaymentByName: string | null;
}

export interface AuditEnrollmentRow {
    bucket: EnrollmentBucket;
    programId: number;
    programName: string;
    personId: number;
    personName: string | null;
    shopifyOrderId: string | null;
    /** Who comped it, for ADMIN_COMPED rows (the AuditLog CREATE row's actor). Null otherwise. */
    compedByName: string | null;
}

type NamedProgram = { id: number; name: string };

/** The program each store variant sells. */
export function programsByVariant(programs: readonly (NamedProgram & { shopifyVariantId: string | null; claimantShopifyVariantId: string | null })[]): Map<string, NamedProgram> {
    const programByVariant = new Map<string, NamedProgram>();
    for (const p of programs) {
        for (const v of programVariantIds(p)) programByVariant.set(v, { id: p.id, name: p.name });
    }
    return programByVariant;
}

/** Each store order's bucket: whether the app claimed, or tracks, everything the order bought. */
export function auditOrders(
    orders: readonly MirrorAuditOrder[],
    { membershipVariants, programByVariant }: { membershipVariants: ReadonlySet<string>; programByVariant: ReadonlyMap<string, NamedProgram> },
    { claimedProcs, claimedEnrolls, trackedExceptions }: {
        claimedProcs: readonly { shopifyOrderId: string | null }[];
        claimedEnrolls: readonly { shopifyOrderId: string | null; programId: number }[];
        /** Payment problems on these orders that count as tracking them. */
        trackedExceptions: readonly { shopifyOrderId: string | null; processId: number | null; programId: number | null; reason?: string | null }[];
    },
): AuditOrderRow[] {
    const membershipClaimed = new Set(claimedProcs.map((r) => r.shopifyOrderId));
    const programsClaimed = new Map<string, Set<number>>();
    for (const r of claimedEnrolls) {
        if (!r.shopifyOrderId) continue;
        const set = programsClaimed.get(r.shopifyOrderId) ?? new Set<number>();
        set.add(r.programId);
        programsClaimed.set(r.shopifyOrderId, set);
    }
    // Tracking is per-kind too: an exception carrying processId covers the
    // MEMBERSHIP half, programId covers THAT program, and an order-level
    // exception (neither set, e.g. UNMATCHED_ORDER) covers the whole order, unless
    // its reason says it is only about a membership no application claims.
    // Without this, one tracked half hides the other half's untracked gap.
    const trackedOrderLevel = new Set<string>();
    const trackedMembership = new Set<string>();
    const trackedPrograms = new Map<string, Set<number>>();
    for (const r of trackedExceptions) {
        if (!r.shopifyOrderId) continue;
        const membershipOnly = r.reason === MEMBERSHIP_BOUGHT_OUTSIDE_APP;
        if (r.processId == null && r.programId == null && !membershipOnly) trackedOrderLevel.add(r.shopifyOrderId);
        if (r.processId != null || membershipOnly) trackedMembership.add(r.shopifyOrderId);
        if (r.programId != null) {
            const set = trackedPrograms.get(r.shopifyOrderId) ?? new Set<number>();
            set.add(r.programId);
            trackedPrograms.set(r.shopifyOrderId, set);
        }
    }

    return orders.map((o) => {
        // What each matched variant should have produced, and whether it did.
        // A kind is ACCOUNTED when claimed or covered by an unresolved exception;
        // UNACCOUNTED kinds are the real gap.
        const unclaimed: string[] = [];
        const unaccounted: string[] = [];
        const expected: string[] = [];
        const orderTracked = !!o.legacyId && trackedOrderLevel.has(o.legacyId);
        for (const v of new Set(o.matchedVariantIds ?? [])) {
            if (membershipVariants.has(v)) {
                if (!expected.includes("membership")) {
                    expected.push("membership");
                    if (!(o.legacyId && membershipClaimed.has(o.legacyId))) {
                        unclaimed.push("membership");
                        if (!orderTracked && !(o.legacyId && trackedMembership.has(o.legacyId))) unaccounted.push("membership");
                    }
                }
            } else {
                const program = programByVariant.get(v);
                const label = `program: ${program?.name ?? v}`;
                if (!expected.includes(label)) {
                    expected.push(label);
                    const claimedSet = o.legacyId ? programsClaimed.get(o.legacyId) : undefined;
                    if (!(program && claimedSet?.has(program.id))) {
                        unclaimed.push(label);
                        const trackedSet = o.legacyId ? trackedPrograms.get(o.legacyId) : undefined;
                        if (!orderTracked && !(program && trackedSet?.has(program.id))) unaccounted.push(label);
                    }
                }
            }
        }
        const bucket: OrderBucket =
            unclaimed.length === 0
                ? "MATCHED"
                : unaccounted.length === 0
                  ? "TRACKED_EXCEPTION"
                  : isPaid(o)
                    ? "UNCLAIMED_PAID"
                    : "UNCLAIMED_UNPAID";
        return {
            bucket,
            orderLegacyId: o.legacyId,
            name: o.name,
            customerEmail: o.customerEmail,
            financialStatus: o.financialStatus,
            totalCents: o.totalCents,
            discountCodes: o.discountCodes,
            // MATCHED rows list everything the order bought; gap rows list only
            // the UNACCOUNTED half (a tracked half is the exception queue's
            // problem, not this row's), so a half-claimed checkout names its gap.
            expected: unaccounted.length > 0 ? unaccounted : unclaimed.length > 0 ? unclaimed : expected,
        };
    });
}

type EnrollmentCreate = { actorId: number; status: string | null };

/** Who created each enrollment and as what, by `personId:programId`, from CREATE audit rows newest first. */
export function newestCreates(
    createRows: readonly { affectedEntityId: number; secondaryAffectedEntity: number | null; actorId: number; newData: unknown }[],
): Map<string, EnrollmentCreate> {
    const createByKey = new Map<string, EnrollmentCreate>();
    for (const r of createRows) {
        const key = `${r.affectedEntityId}:${r.secondaryAffectedEntity}`;
        if (createByKey.has(key)) continue; // desc order → first is newest
        const status = (normalizeAuditData(r.newData) as { status?: string } | null)?.status ?? null;
        createByKey.set(key, { actorId: r.actorId, status });
    }
    return createByKey;
}

type AuditedEnrollment = { personId: number; programId: number; shopifyOrderId: string | null; wasOrgMemberAtApproval: boolean | null; enrollmentBasis: string | null };

// A payment-bearing (free programs already filtered) enrollment CREATED active = admin comp.
// One created with a basis is a $0 member place: its creator is the family, who comped nobody.
// ponytail: a household-merge (membership-ops/people/merge) moves an enrollment to
// the surviving personId but the CREATE audit row still names the OLD personId, so a merged
// comp misses this lookup and falls to NO_PAYMENT_BASIS instead of ADMIN_COMPED. Safe
// direction (surfaces, never hides) and rare; re-key by merge history if it gets noisy.
export function adminComp(e: AuditedEnrollment, createByKey: ReadonlyMap<string, EnrollmentCreate>): EnrollmentCreate | undefined {
    if (e.shopifyOrderId || e.enrollmentBasis != null || e.wasOrgMemberAtApproval != null) return undefined;
    const created = createByKey.get(`${e.personId}:${e.programId}`);
    return created?.status === "ACTIVE" ? created : undefined;
}

/** What the store's mirror says about recorded order ids. */
export type MirrorFacts = {
    inMirror: ReadonlySet<string>;
    reversedIds: ReadonlySet<string>;
    /** The lowest real order id mirrored; null when the mirror is empty. */
    minReal: bigint | null;
};

/** A recorded order's bucket. An id below the mirror's low-water mark is pre-mirror history, informational and not a gap. */
function orderBucket(id: string, { inMirror, reversedIds, minReal }: MirrorFacts) {
    if (!inMirror.has(id)) return minReal != null && /^\d+$/.test(id) && BigInt(id) < minReal ? "PRE_MIRROR" : "ORDER_NOT_IN_MIRROR";
    return reversedIds.has(id) ? "ORDER_REVERSED" : "ORDER_MATCHED";
}

/** An open payment problem covers only a gap, so a stray one never hides a matched row. */
const orTracked = <B extends string>(raw: B, tracked: boolean): B | "TRACKED_EXCEPTION" =>
    tracked && (raw === "NO_PAYMENT_BASIS" || raw === "ORDER_NOT_IN_MIRROR") ? "TRACKED_EXCEPTION" : raw;

export function membershipBucket(p: { shopifyOrderId: string | null; manualPaymentById: number | null }, mirrored: MirrorFacts, tracked: boolean): MembershipBucket {
    if (p.shopifyOrderId) return orTracked(orderBucket(p.shopifyOrderId, mirrored), tracked);
    return p.manualPaymentById != null ? "MANUAL_PAYMENT" : orTracked("NO_PAYMENT_BASIS", tracked);
}

export function enrollmentBucket(e: AuditedEnrollment, mirrored: MirrorFacts, comped: boolean, tracked: boolean): EnrollmentBucket {
    if (e.shopifyOrderId) return orTracked(orderBucket(e.shopifyOrderId, mirrored), tracked);
    if (e.wasOrgMemberAtApproval != null) return "SCHOLARSHIP_APPROVED";
    if (e.enrollmentBasis === "OUTSIDE_PAYMENT") return "PAID_OUTSIDE_STORE";
    if (e.enrollmentBasis === "COMP" || comped) return "ADMIN_COMPED";
    return orTracked("NO_PAYMENT_BASIS", tracked);
}
