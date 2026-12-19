import type { CheckGate, CloseReason, OrgMembershipProcessKind, OrgMembershipProcessStatus, Prisma } from "@/generated/prisma/client";
import type { SystemActorName } from "@/lib/auditActor";
import type { DbClient } from "@/lib/db-client";
import { householdCheckGate, recordedBlockFrom } from "@/lib/membership/checkGate";
import { jsonField } from "@/lib/membership/checkStanding";
import { REVERSAL_KINDS } from "@/lib/finance/reconcile/exceptions";
import type { TrackDriftClass } from "@/lib/lifecycleDriftClasses";

/*
 * Compares each process row's track columns with what today's columns say they should
 * be, and its derived status with its stored one. Read-only.
 */

export const HOUSEHOLD_KINDS: readonly OrgMembershipProcessKind[] = ["INITIAL", "RENEWAL"];
export const AGREEMENT_KINDS: readonly OrgMembershipProcessKind[] = ["PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT", "MEMBERSHIP_RESIGN"];
export const BEFORE_SUBMIT: readonly OrgMembershipProcessStatus[] = ["INTAKE", "PENDING_RENEWAL"];
export const AFTER_SUBMIT: readonly OrgMembershipProcessStatus[] = [
    "PENDING_EXTERNAL_ACTION", "PENDING_BG_REVIEW", "PENDING_PAYMENT", "PENDING_BG_CLEARANCE", "ACTIVE", "RENEWAL_PENDING_BG", "PENDING_REFUND",
];
/** Steps a household application no longer takes. */
const LEGACY_HOUSEHOLD_STEPS: readonly OrgMembershipProcessStatus[] = ["RENEWAL_PENDING_BG", "PENDING_BG_REVIEW"];

/** How long after a change in its household an application is left for the next run. */
export const IN_FLIGHT_MS = 15 * 60_000;

/** The sweep's own audit rows: they record its heal, not a change in flight. */
export const RECONCILE_ACTOR: SystemActorName = "cron:lifecycle-reconcile";

export type TrackRow = {
    id: number;
    kind: OrgMembershipProcessKind;
    status: OrgMembershipProcessStatus;
    derivedStatus: OrgMembershipProcessStatus;
    archivedFromStatus: OrgMembershipProcessStatus | null;
    orgMembershipId: number | null;
    subjectPersonId: number | null;
    requestedForHouseholdId: number | null;
    checkGate: CheckGate;
    submittedAt: Date | null;
    refundOwedAt: Date | null;
    blockedAt: Date | null;
    archivedAt: Date | null;
    archivedReason: CloseReason | null;
    activatedAt: Date | null;
    paymentReversedAt: Date | null;
    paidAt: Date | null;
    contractSignedAt: Date | null;
};

/** What the rest of the database says about one row, read by `scanTrackDrift`. */
export type TrackFacts = {
    /** Its household's membership is denied. */
    householdDenied: boolean;
    /** The gate `householdCheckGate` computes now; null where the gate's writer does not own it. */
    expectedGate: CheckGate | null;
    /** An audit row shows it reaching a step past intake (read for blocked applications). */
    leftIntake: boolean;
    /** Its block is a check review's rejection (read for blocked applications). */
    reviewBlock: boolean;
    /** The order in its payment slot has a reversal-ledger row. */
    orderReversed: boolean;
    /** The order in its payment slot has an unresolved reversal problem and no ledger row. */
    reversalUnrecorded: boolean;
    /** Its unrefunded paying row is a Board grant or a certified payment. */
    manualPaying: boolean;
    /** Its household changed in the last few minutes, or its settle is stuck. */
    inFlight: boolean;
};

const NO_FACTS: TrackFacts = {
    householdDenied: false,
    expectedGate: null,
    leftIntake: false,
    reviewBlock: false,
    orderReversed: false,
    reversalUnrecorded: false,
    manualPaying: false,
    inFlight: false,
};

/** Who owns a row of each kind: a household for its applications and re-sign, a person for the rest. */
export function ownerRuleHolds(row: Pick<TrackRow, "kind" | "orgMembershipId" | "subjectPersonId" | "requestedForHouseholdId">): boolean {
    if (HOUSEHOLD_KINDS.includes(row.kind) || row.kind === "MEMBERSHIP_RESIGN") return row.orgMembershipId !== null && row.subjectPersonId === null;
    if (row.kind === "PERSON_BG") return row.subjectPersonId !== null || row.requestedForHouseholdId !== null;
    return row.subjectPersonId !== null;
}

/** The household application's track columns that disagree with today's columns. */
function householdTrackHits(row: TrackRow, facts: TrackFacts): TrackDriftClass[] {
    const hits: TrackDriftClass[] = [];
    const paid = row.paidAt !== null;
    const submitted = BEFORE_SUBMIT.includes(row.status) ? false : row.status === "BLOCKED" ? facts.leftIntake : AFTER_SUBMIT.includes(row.status);
    if (submitted !== (row.submittedAt !== null)) hits.push("track-submitted-at");
    const refundOwed = facts.householdDenied && paid && row.status !== "ACTIVE";
    if (refundOwed !== (row.refundOwedAt !== null)) hits.push("track-refund-owed-at");
    if (row.status !== "ACTIVE" && facts.expectedGate !== null && facts.expectedGate !== row.checkGate) hits.push("track-check-gate");
    const blocked = row.status === "BLOCKED" && !facts.reviewBlock;
    if (blocked !== (row.blockedAt !== null)) hits.push("track-blocked-at");
    if ((row.status === "ACTIVE") !== (row.activatedAt !== null)) hits.push("track-activated-at");
    const reversed = paid && facts.orderReversed;
    if (reversed !== (row.paymentReversedAt !== null)) hits.push("track-payment-reversed-at");
    return hits;
}

/** A stored status the derivation disagrees with, by the class that explains it; null when it agrees or the row is accepted as is. */
function statusHit(row: TrackRow, explained: number): TrackDriftClass | null {
    if (row.derivedStatus === row.status) return null;
    const household = HOUSEHOLD_KINDS.includes(row.kind);
    if (household && LEGACY_HOUSEHOLD_STEPS.includes(row.status)) return "legacy-status";
    if (AGREEMENT_KINDS.includes(row.kind) && row.status === "ACTIVE" && row.contractSignedAt === null) return "agreement-signed-without-time";
    // A denied household's paid application is held at its step and derives PENDING_REFUND: they agree.
    if (household && row.derivedStatus === "PENDING_REFUND" && row.status !== "ARCHIVED") return null;
    if (BEFORE_SUBMIT.includes(row.status) && row.checkGate === "BLOCKED" && row.derivedStatus === "BLOCKED") return "accepted-blocked-before-submit";
    if (row.status === "PENDING_PAYMENT" && row.checkGate === "NOT_STARTED" && row.derivedStatus === "PENDING_EXTERNAL_ACTION") return "accepted-check-fell-back";
    // A track column that disagrees, or an unrecorded reversal, already explains the status and is listed on its own.
    return explained > 0 ? null : "status-disagrees";
}

/** Every class one row falls in. */
export function classifyTrackRow(row: TrackRow, facts: TrackFacts = NO_FACTS): TrackDriftClass[] {
    const hits: TrackDriftClass[] = [];
    if (!ownerRuleHolds(row)) hits.push("owner-rule");
    const household = HOUSEHOLD_KINDS.includes(row.kind);

    if (row.status === "ARCHIVED") {
        const tracks: TrackDriftClass[] = [];
        if (row.archivedAt === null) tracks.push("track-archived-at");
        if (!AGREEMENT_KINDS.includes(row.kind) && row.archivedReason === null) tracks.push("track-archived-reason");
        hits.push(...tracks);
        if (household && row.activatedAt !== null && row.archivedFromStatus === "ACTIVE") hits.push("info-activated-then-closed");
        const status = statusHit(row, tracks.length);
        return status ? [...hits, status] : hits;
    }

    if (facts.inFlight) return [...hits, "info-settle-in-flight"];

    const tracks: TrackDriftClass[] = [];
    if (row.archivedAt !== null) tracks.push("track-archived-at");
    if (row.archivedReason !== null) tracks.push("track-archived-reason");
    if (household) tracks.push(...householdTrackHits(row, facts));
    if (row.kind === "PERSON_BG" && (row.status === "BLOCKED") !== (row.blockedAt !== null)) tracks.push("track-blocked-at");
    hits.push(...tracks);

    const unrecorded = household && facts.reversalUnrecorded;
    if (unrecorded) hits.push("reversal-not-in-ledger");
    if (household && row.paidAt !== null && facts.orderReversed && facts.manualPaying) hits.push("known-manual-payment-on-reversed-order");
    const status = statusHit(row, tracks.length + (unrecorded ? 1 : 0));
    return status ? [...hits, status] : hits;
}

export type TrackFinding = { processId: number; status: OrgMembershipProcessStatus; cls: TrackDriftClass };

/**
 * Households with a change in the last `IN_FLIGHT_MS`: an audit row on one of their
 * applications, or on a check review of someone in the household or asked for by it.
 * Also the ids of the applications changed in that time.
 */
async function recentlyChanged(db: DbClient, now: Date): Promise<{ households: Set<number>; processes: Set<number> }> {
    const recent = await db.auditLog.findMany({
        where: {
            tableName: "OrgMembershipProcess",
            timestamp: { gte: new Date(now.getTime() - IN_FLIGHT_MS) },
            OR: [{ actorSystem: null }, { actorSystem: { not: RECONCILE_ACTOR } }],
        },
        select: { affectedEntityId: true },
    });
    const processes = new Set(recent.map((a) => a.affectedEntityId));
    const reviews = processes.size === 0 ? [] : await db.orgMembershipProcess.findMany({
        where: { id: { in: [...processes] }, kind: "PERSON_BG" },
        select: { requestedForHouseholdId: true, subjectPerson: { select: { householdId: true } } },
    });
    const households = new Set(reviews.flatMap((r) => [r.requestedForHouseholdId, r.subjectPerson?.householdId ?? null].filter((id): id is number => id !== null)));
    return { households, processes };
}

/**
 * For blocked applications, read in one query: the ones an audit row moved to a step
 * past intake, and the ones whose block is a check review's rejection.
 */
async function blockedFacts(db: DbClient, ids: number[]): Promise<{ leftIntake: Set<number>; reviewBlock: Set<number> }> {
    if (ids.length === 0) return { leftIntake: new Set(), reviewBlock: new Set() };
    const rows = await db.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: ids } },
        orderBy: { id: "desc" },
        select: { affectedEntityId: true, oldData: true, newData: true },
    });
    const past = (value: unknown) => AFTER_SUBMIT.some((s) => s === value);
    const leftIntake = new Set(rows.flatMap((r) => (past(jsonField(r.newData, "status")) ? [r.affectedEntityId] : [])));
    const reviewBlock = new Set(ids.filter((id) => recordedBlockFrom(rows.filter((r) => r.affectedEntityId === id)) !== null));
    return { leftIntake, reviewBlock };
}

/**
 * Every finding over the process rows `where` picks, every row by default. A household
 * application's gate is computed for the open ones of households that are not denied, as
 * the gate's writer keeps them.
 */
export async function scanTrackDrift(
    db: DbClient,
    now: Date = new Date(),
    where: Prisma.OrgMembershipProcessWhereInput = {},
): Promise<{ findings: TrackFinding[]; scanned: number }> {
    const rows = await db.orgMembershipProcess.findMany({
        where,
        select: {
            id: true,
            kind: true,
            status: true,
            derivedStatus: true,
            archivedFromStatus: true,
            orgMembershipId: true,
            subjectPersonId: true,
            requestedForHouseholdId: true,
            checkGate: true,
            submittedAt: true,
            refundOwedAt: true,
            blockedAt: true,
            archivedAt: true,
            archivedReason: true,
            activatedAt: true,
            paymentReversedAt: true,
            paidAt: true,
            contractSignedAt: true,
            shopifyOrderId: true,
            appliesToYear: true,
            membershipYear: true,
            bgSettleFailedAt: true,
            orgMembership: { select: { householdId: true, status: true } },
        },
        orderBy: { id: "asc" },
    });
    const household = rows.filter((r) => HOUSEHOLD_KINDS.includes(r.kind));
    const paidOrders = [...new Set(household.flatMap((r) => (r.paidAt !== null && r.shopifyOrderId !== null ? [r.shopifyOrderId] : [])))];

    const ledger = paidOrders.length === 0 ? [] : await db.orderReversal.findMany({ where: { shopifyOrderId: { in: paidOrders }, clearedAt: null }, select: { shopifyOrderId: true } });
    const reversed = new Set(ledger.map((l) => l.shopifyOrderId));
    const unresolved = paidOrders.length === 0 ? [] : await db.paymentException.findMany({
        where: { shopifyOrderId: { in: paidOrders }, kind: { in: REVERSAL_KINDS }, status: { not: "RESOLVED" } },
        select: { shopifyOrderId: true },
    });
    const reportedReversed = new Set(unresolved.flatMap((e) => (e.shopifyOrderId === null ? [] : [e.shopifyOrderId])));
    const paidIds = household.filter((r) => r.paidAt !== null).map((r) => r.id);
    const manual = paidIds.length === 0 ? [] : await db.membershipPayment.findMany({
        where: { processId: { in: paidIds }, paying: true, refundSource: null, kind: { not: "STORE_ORDER" } },
        select: { processId: true },
    });
    const manualPaying = new Set(manual.map((m) => m.processId));
    const blocked = await blockedFacts(db, household.filter((r) => r.status === "BLOCKED").map((r) => r.id));
    const changed = await recentlyChanged(db, now);
    // A gate depends on the household and the year it is judged for; a blocked application also reads its own block.
    const gates = new Map<string, CheckGate>();
    const gateOf = async (householdId: number, row: (typeof rows)[number]): Promise<CheckGate> => {
        if (row.status === "BLOCKED") return householdCheckGate(db, householdId, row);
        const key = `${householdId}|${row.kind}|${row.appliesToYear}|${row.membershipYear}`;
        const known = gates.get(key);
        if (known) return known;
        const gate = await householdCheckGate(db, householdId, row);
        gates.set(key, gate);
        return gate;
    };

    const findings: TrackFinding[] = [];
    for (const row of rows) {
        let facts = NO_FACTS;
        if (HOUSEHOLD_KINDS.includes(row.kind) && row.status !== "ARCHIVED") {
            const householdId = row.orgMembership?.householdId ?? null;
            const householdDenied = row.orgMembership?.status === "DENIED";
            const order = row.shopifyOrderId;
            const orderReversed = order !== null && reversed.has(order);
            const inFlight = row.bgSettleFailedAt !== null || changed.processes.has(row.id) || (householdId !== null && changed.households.has(householdId));
            const judged = householdId !== null && !householdDenied && row.status !== "ACTIVE" && !inFlight;
            facts = {
                householdDenied,
                expectedGate: judged ? await gateOf(householdId, row) : null,
                leftIntake: blocked.leftIntake.has(row.id),
                reviewBlock: blocked.reviewBlock.has(row.id),
                orderReversed,
                reversalUnrecorded: row.paidAt !== null && order !== null && !orderReversed && reportedReversed.has(order),
                manualPaying: manualPaying.has(row.id),
                inFlight,
            };
        }
        for (const cls of classifyTrackRow(row, facts)) findings.push({ processId: row.id, status: row.status, cls });
    }
    return { findings, scanned: rows.length };
}
