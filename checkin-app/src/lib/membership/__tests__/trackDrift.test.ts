import { classifyTrackRow, ownerRuleHolds, type TrackFacts, type TrackRow } from "@/lib/membership/trackDrift";
import { TRACK_DRIFT_CLASSES, driftClass, onProblems, type TrackDriftClass } from "@/lib/lifecycleDriftClasses";

const T = new Date("2026-11-01T12:00:00Z");

/** A joining application waiting for payment, every track column in step. */
const waiting: TrackRow = {
    id: 1,
    kind: "INITIAL",
    status: "PENDING_PAYMENT",
    derivedStatus: "PENDING_PAYMENT",
    archivedFromStatus: null,
    orgMembershipId: 10,
    subjectPersonId: null,
    requestedForHouseholdId: null,
    checkGate: "UNDERWAY",
    submittedAt: T,
    refundOwedAt: null,
    blockedAt: null,
    archivedAt: null,
    archivedReason: null,
    activatedAt: null,
    paymentReversedAt: null,
    paidAt: null,
    contractSignedAt: T,
};

const facts: TrackFacts = {
    householdDenied: false,
    expectedGate: "UNDERWAY",
    leftIntake: false,
    reviewBlock: false,
    orderReversed: false,
    reversalUnrecorded: false,
    manualPaying: false,
    inFlight: false,
};

describe("classifyTrackRow", () => {
    it("finds nothing on a row in step", () => {
        expect(classifyTrackRow(waiting, facts)).toEqual([]);
    });

    const columns: [string, Partial<TrackRow>, TrackDriftClass][] = [
        ["submittedAt", { submittedAt: null }, "track-submitted-at"],
        ["archivedAt on an open row", { archivedAt: T }, "track-archived-at"],
        ["archivedReason on an open row", { archivedReason: "BOARD" }, "track-archived-reason"],
        ["blockedAt with no block", { blockedAt: T }, "track-blocked-at"],
        ["activatedAt on a waiting row", { activatedAt: T }, "track-activated-at"],
        ["paymentReversedAt with no ledger row", { paidAt: T, paymentReversedAt: T, status: "PENDING_BG_CLEARANCE", derivedStatus: "PENDING_BG_CLEARANCE" }, "track-payment-reversed-at"],
    ];
    it.each(columns)("reports %s", (_name, change, cls) => {
        expect(classifyTrackRow({ ...waiting, ...change }, facts)).toContain(cls);
    });

    it("reports a stored gate the people's checks no longer give", () => {
        expect(classifyTrackRow(waiting, { ...facts, expectedGate: "CLEARED" })).toEqual(["track-check-gate"]);
    });

    it("does not judge an active application's gate, which its writer leaves alone", () => {
        const active: TrackRow = { ...waiting, status: "ACTIVE", derivedStatus: "ACTIVE", paidAt: T, activatedAt: T, checkGate: "UNDERWAY" };
        expect(classifyTrackRow(active, { ...facts, expectedGate: "CLEARED" })).toEqual([]);
    });

    it("reports an active application with no activation time", () => {
        const active: TrackRow = { ...waiting, status: "ACTIVE", derivedStatus: "ACTIVE", paidAt: T, checkGate: "CLEARED" };
        expect(classifyTrackRow(active, facts)).toEqual(["track-activated-at"]);
    });

    it("expects refundOwedAt on a paid application of a denied household, and agrees on its held step", () => {
        const held: TrackRow = { ...waiting, status: "PENDING_BG_CLEARANCE", derivedStatus: "PENDING_REFUND", paidAt: T, refundOwedAt: T };
        expect(classifyTrackRow(held, { ...facts, householdDenied: true, expectedGate: null })).toEqual([]);
        expect(classifyTrackRow({ ...held, refundOwedAt: null }, { ...facts, householdDenied: true, expectedGate: null })).toEqual(["track-refund-owed-at"]);
    });

    it("expects blockedAt only on a block that is not a check review's", () => {
        const blocked: TrackRow = { ...waiting, status: "BLOCKED", derivedStatus: "BLOCKED", checkGate: "BLOCKED" };
        expect(classifyTrackRow(blocked, { ...facts, expectedGate: "BLOCKED", leftIntake: true, reviewBlock: true })).toEqual([]);
        expect(classifyTrackRow(blocked, { ...facts, expectedGate: "BLOCKED", leftIntake: true, reviewBlock: false })).toEqual(["track-blocked-at"]);
    });

    it("expects a blocked application submitted only when it left intake", () => {
        const blocked: TrackRow = { ...waiting, status: "BLOCKED", derivedStatus: "BLOCKED", checkGate: "BLOCKED" };
        expect(classifyTrackRow(blocked, { ...facts, expectedGate: "BLOCKED", reviewBlock: true, leftIntake: false })).toEqual(["track-submitted-at"]);
    });

    it("lists an unsubmitted application blocked by its household's check as accepted", () => {
        const row: TrackRow = { ...waiting, status: "INTAKE", derivedStatus: "BLOCKED", checkGate: "BLOCKED", submittedAt: null, contractSignedAt: null };
        expect(classifyTrackRow(row, { ...facts, expectedGate: "BLOCKED" })).toEqual(["accepted-blocked-before-submit"]);
    });

    it("lists a waiting application whose check is no longer started as accepted", () => {
        const row: TrackRow = { ...waiting, derivedStatus: "PENDING_EXTERNAL_ACTION", checkGate: "NOT_STARTED" };
        expect(classifyTrackRow(row, { ...facts, expectedGate: "NOT_STARTED" })).toEqual(["accepted-check-fell-back"]);
    });

    it("still reports a missing track column on an accepted row", () => {
        const row: TrackRow = { ...waiting, derivedStatus: "PENDING_EXTERNAL_ACTION", checkGate: "NOT_STARTED", archivedReason: "BOARD" };
        expect(classifyTrackRow(row, { ...facts, expectedGate: "NOT_STARTED" })).toEqual(["track-archived-reason", "accepted-check-fell-back"]);
    });

    it("does not accept a row that matches on its stored status only", () => {
        const row: TrackRow = { ...waiting, derivedStatus: "PENDING_BG_CLEARANCE", checkGate: "NOT_STARTED" };
        expect(classifyTrackRow(row, { ...facts, expectedGate: "NOT_STARTED" })).toEqual(["status-disagrees"]);
    });

    it("reports a status disagreement only when no track column explains it", () => {
        expect(classifyTrackRow({ ...waiting, derivedStatus: "PENDING_EXTERNAL_ACTION" }, facts)).toEqual(["status-disagrees"]);
        expect(classifyTrackRow({ ...waiting, derivedStatus: "INTAKE", submittedAt: null }, facts)).toEqual(["track-submitted-at"]);
    });

    it("names a household application at a step no longer used", () => {
        const row: TrackRow = { ...waiting, kind: "RENEWAL", status: "RENEWAL_PENDING_BG", derivedStatus: "PENDING_PAYMENT" };
        expect(classifyTrackRow(row, facts)).toEqual(["legacy-status"]);
    });

    it("names an agreement marked signed with no signing time", () => {
        const row: TrackRow = { ...waiting, kind: "PERSON_AGREEMENT", orgMembershipId: null, subjectPersonId: 5, status: "ACTIVE", derivedStatus: "PENDING_EXTERNAL_ACTION", contractSignedAt: null };
        expect(classifyTrackRow(row)).toEqual(["agreement-signed-without-time"]);
    });

    it("reports a paid application whose order's reversal is not in the ledger", () => {
        const paid: TrackRow = { ...waiting, status: "PENDING_BG_CLEARANCE", derivedStatus: "PENDING_BG_CLEARANCE", paidAt: T };
        expect(classifyTrackRow(paid, { ...facts, reversalUnrecorded: true })).toEqual(["reversal-not-in-ledger"]);
    });

    it("gives a cleared application held for its unrecorded reversal one line, not a status line too", () => {
        const held: TrackRow = { ...waiting, status: "PENDING_BG_CLEARANCE", derivedStatus: "ACTIVE", paidAt: T, checkGate: "CLEARED" };
        expect(classifyTrackRow(held, { ...facts, expectedGate: "CLEARED", reversalUnrecorded: true })).toEqual(["reversal-not-in-ledger"]);
    });

    it("lists a manual payment marked reversed by an earlier order as known", () => {
        const paid: TrackRow = { ...waiting, status: "PENDING_BG_CLEARANCE", derivedStatus: "PENDING_BG_CLEARANCE", paidAt: T, paymentReversedAt: T };
        expect(classifyTrackRow(paid, { ...facts, orderReversed: true, manualPaying: true })).toEqual(["known-manual-payment-on-reversed-order"]);
    });

    it("checks a closed row's close time and reason, and lists one closed after activating", () => {
        const closed: TrackRow = { ...waiting, status: "ARCHIVED", derivedStatus: "ARCHIVED", archivedAt: T, archivedReason: "BOARD" };
        expect(classifyTrackRow(closed)).toEqual([]);
        expect(classifyTrackRow({ ...closed, archivedFromStatus: "ACTIVE", activatedAt: T })).toEqual(["info-activated-then-closed"]);
        expect(classifyTrackRow({ ...closed, archivedReason: null })).toEqual(["track-archived-reason"]);
        expect(classifyTrackRow({ ...closed, archivedAt: null, archivedReason: null, derivedStatus: "PENDING_PAYMENT" })).toEqual(["track-archived-at", "track-archived-reason"]);
    });

    it("needs no close reason on an agreement row", () => {
        const closed: TrackRow = { ...waiting, kind: "KEY_VOLUNTEER_AGREEMENT", orgMembershipId: null, subjectPersonId: 5, status: "ARCHIVED", derivedStatus: "ARCHIVED", archivedAt: T };
        expect(classifyTrackRow(closed)).toEqual([]);
    });

    it("skips an application whose settle is in flight, but still checks its owner", () => {
        expect(classifyTrackRow({ ...waiting, submittedAt: null }, { ...facts, inFlight: true })).toEqual(["info-settle-in-flight"]);
        expect(classifyTrackRow({ ...waiting, orgMembershipId: null }, { ...facts, inFlight: true })).toEqual(["owner-rule", "info-settle-in-flight"]);
    });

    it("compares a check review's blockedAt with its step", () => {
        const review: TrackRow = { ...waiting, kind: "PERSON_BG", orgMembershipId: null, subjectPersonId: 5, status: "BLOCKED", derivedStatus: "PENDING_BG_REVIEW" };
        expect(classifyTrackRow(review)).toEqual(["track-blocked-at"]);
    });
});

describe("ownerRuleHolds", () => {
    const owners: [TrackRow["kind"], Pick<TrackRow, "orgMembershipId" | "subjectPersonId" | "requestedForHouseholdId">, boolean][] = [
        ["INITIAL", { orgMembershipId: 1, subjectPersonId: null, requestedForHouseholdId: null }, true],
        ["INITIAL", { orgMembershipId: 1, subjectPersonId: 2, requestedForHouseholdId: null }, false],
        ["MEMBERSHIP_RESIGN", { orgMembershipId: null, subjectPersonId: null, requestedForHouseholdId: null }, false],
        ["PERSON_BG", { orgMembershipId: null, subjectPersonId: null, requestedForHouseholdId: 3 }, true],
        ["PERSON_BG", { orgMembershipId: null, subjectPersonId: null, requestedForHouseholdId: null }, false],
        ["KEY_VOLUNTEER_AGREEMENT", { orgMembershipId: 1, subjectPersonId: 2, requestedForHouseholdId: null }, true],
        ["PERSON_AGREEMENT", { orgMembershipId: null, subjectPersonId: null, requestedForHouseholdId: null }, false],
    ];
    it.each(owners)("%s %o holds: %s", (kind, owner, holds) => {
        expect(ownerRuleHolds({ kind, ...owner })).toBe(holds);
    });
});

describe("drift classes", () => {
    it("puts gate and invariant findings on Problems, and keeps the rest to System Status", () => {
        expect(onProblems("gate")).toBe(true);
        expect(onProblems("invariant")).toBe(true);
        expect(onProblems("accepted")).toBe(false);
        expect(onProblems("known")).toBe(false);
        expect(onProblems("info")).toBe(false);
    });

    it("gives every class on Problems a line telling the Board what to do", () => {
        for (const cls of Object.values(TRACK_DRIFT_CLASSES)) expect(cls.action.length).toBeGreaterThan(20);
        expect(driftClass("legacy-status")?.tier).toBe("gate");
        expect(driftClass("I1")).toBeNull();
    });
});
