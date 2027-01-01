import { Prisma, type OrgMembershipProcess, type OrgMembershipProcessStatus } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { endBackgroundCheck, recordBackgroundCheck } from "@/lib/person/backgroundCheckCommands";
import { ServiceError } from "@checkin/component-kit";
import { REVIEW_ERROR_STATUS } from "@/lib/membership/reviewErrorStatus";
import { deliverOutbox, enqueueToHouseholdLeads, enqueueToList, withdrawOutbox } from "@/lib/emailOutbox";
import { enqueueCongrats } from "@/lib/membership/payment";
import { notifyBoardCheckRejected } from "@/lib/membership/boardAlerts";
import type { SettleStep } from "@/lib/membership/settleHouseholdBg";
import { config } from "@/lib/config";
import { isoDay, parseDay, type CalendarDay } from "@/lib/time";
import { canonicalizeEmail } from "@/lib/emailNormalize";
import { runClearanceStep } from "@/lib/membership/clearanceSteps";
import { personActor, recordAudit, type AuditActor } from "@/lib/auditActor";
import { sharesHousehold } from "@/lib/conflictOfInterest";
import { type DbClient, type TxClient } from "@/lib/db-client";
import { awaitingBgReview, fromWhere, personBgOpen } from "@/lib/membership/lifecycle";
import { WRONG_PERSON_CLOSE, blockedResetStatus, deniedReviewRefusal, lastWrongPersonClose, reopenRefusal, resetRequestRefusal, resetTarget, undoRefusal, type BlockedResetRow } from "@/lib/membership/rules/checkReviewReset";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { lockHouseholdRows } from "@/lib/household/archiveGuard";
import { householdLeadsWhere } from "@/lib/household/leads";
import { lockPersonRows, lockProcessRows } from "@/lib/lockOrder";
import { SIGN_IN_VERIFIED_PERSON } from "@/lib/person/filters";
import { householdCheckStarted, jsonField, reviewHoldsRejection } from "@/lib/membership/checkStanding";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import { attesterRefusal, attestOutcome, rejectionState, reviewStep, volunteerTick, type RejectionState } from "@/lib/membership/rules/checkReview";
import { rolesToFlags } from "@/lib/roles";
import { findSelfGrantRefusal, recordSelfGrantRefusal, refuseSelfGrant, SELF_GRANT_REFUSAL_MESSAGE, type GrantSubject, type SelfGrantRefusal } from "@/lib/membership/selfGrantGuard";

export { blockedResetStatus };

// Loaded on use: settleHouseholdBg imports review.ts, and a static import closes that cycle at load.
const settleModule = () => import("@/lib/membership/settleHouseholdBg");

/**
 * Background-check review: a check review (PERSON_BG) is about one person. Two
 * DISTINCT eligible reviewers (isBackgroundCheckReviewer, or the Board) each decide
 * independently; neither may be the person, share a household with them or the
 * household the review was requested for, or share a household with each other.
 *   - 2 APPROVE  -> the person's lastBackgroundCheck is stamped and the review resolves.
 *   - 1 REJECT   -> the review is BLOCKED and undecided (`rejectionState`): a second
 *                   reviewer may still decide it, and the rejector may change their
 *                   answer to approve, which starts it over.
 *   - one of each -> split: it waits for a board reset.
 *   - 2 REJECT   -> decided: the person's check date ends, and only a board reset,
 *                   which gives the date back, changes it.
 * A household application is never reviewed itself: after every outcome
 * settleHouseholdBg moves it on its people's standing.
 *
 * The system never sees the check itself — only the attestations.
 */

/**
 * Board members are implicit background-check reviewers (small-org policy):
 * anywhere an explicit reviewer is required — the queue, PII visibility and the
 * attestation — a board member qualifies too.
 * Single source of truth so the API gate, the service, and the UI can't drift.
 */
export function canReviewBackgroundChecks(u: {
    isBackgroundCheckReviewer?: boolean | null;
    isBoardMember?: boolean | null;
}): boolean {
    return Boolean(u.isBackgroundCheckReviewer || u.isBoardMember);
}

export class ReviewError extends ServiceError {
    constructor(
        public readonly code:
            | "not_reviewer"
            | "not_found"
            | "wrong_phase"
            | "same_household_applicant"
            | "same_household_reviewer"
            | "already_attested"
            | "invalid_subject"
            | "invalid_input"
            | "not_undoable"
            | "shopify_unavailable"
            | "held_step_unknown",
        message: string,
    ) {
        super(REVIEW_ERROR_STATUS[code], message, code);
        this.name = "ReviewError";
    }
}

/** A self-grant refused inside a review transaction; `reviewTransaction` records it after the rollback. */
export class SelfGrantRefusedError extends ReviewError {
    constructor(public readonly refusal: SelfGrantRefusal, message: string) {
        super("same_household_applicant", message);
    }
}

/** A review transaction whose self-grant refusal is recorded outside it, so the audit row outlives the rollback. */
export async function reviewTransaction<T>(fn: (tx: TxClient) => Promise<T>): Promise<T> {
    try {
        return await prisma.$transaction(fn);
    } catch (e) {
        if (e instanceof SelfGrantRefusedError) await recordSelfGrantRefusal(prisma, e.refusal);
        throw e;
    }
}

/** Writes the email to the background-check reviewer list that an application awaits review; returns its outbox id. */
export async function notifyReviewers(db: DbClient): Promise<number[]> {
    return [await enqueueToList(db, "bgReviewer", "membership.reviewNeeded", { actionLink: `${config.baseUrl()}/membership-ops/review` })];
}

async function loadReviewer(reviewerId: number) {
    const person = await prisma.person.findUnique({ where: { id: reviewerId }, select: { id: true, householdId: true, roles: { select: { role: true } } } });
    if (!person) return null;
    const { isBackgroundCheckReviewer, isBoardMember } = rolesToFlags(person.roles);
    return { id: person.id, householdId: person.householdId, isBackgroundCheckReviewer, isBoardMember };
}

type ReviewTarget = { orgMembershipId: number | null; subjectPersonId: number | null; requestedForHouseholdId?: number | null };

/**
 * The household a process is about, for the same-household conflict checks: the
 * subject's for a named check review, else the membership's, else the household a
 * consent review was requested for. Null when none resolves.
 */
export async function applicantHousehold(db: DbClient, process: ReviewTarget): Promise<number | null> {
    if (process.subjectPersonId) {
        const p = await db.person.findUnique({ where: { id: process.subjectPersonId }, select: { householdId: true } });
        return p?.householdId ?? null;
    }
    if (process.orgMembershipId) {
        const m = await db.orgMembership.findUnique({ where: { id: process.orgMembershipId }, select: { householdId: true } });
        return m?.householdId ?? null;
    }
    return process.requestedForHouseholdId ?? null;
}

/**
 * Every household a review's decision touches: the applicant household and, for a
 * consent review, the household it was requested for. A reviewer or Board member in
 * any of them is barred, and each is settled after the decision.
 */
export async function reviewHouseholds(db: DbClient, process: ReviewTarget): Promise<number[]> {
    const ids = [await applicantHousehold(db, process), process.requestedForHouseholdId ?? null];
    return [...new Set(ids.filter((id): id is number => id !== null))];
}

/** The adults a consent review may name: the requested household's live leads. */
async function liveHouseholdLeadIds(db: DbClient, householdId: number): Promise<number[]> {
    const leads = await db.person.findMany({ where: householdLeadsWhere(householdId), select: { id: true } });
    return leads.map((l) => l.id);
}

/**
 * Subject ids off a request body, reduced to plausible ids. Junk becomes an empty
 * list rather than a 500, and the service then rejects it as an unnamed decision —
 * the same 400 as sending nothing.
 */
export function subjectIds(raw: unknown): number[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    return raw.filter((v): v is number => Number.isInteger(v) && v > 0);
}

/**
 * IDs of the check reviews this reviewer may currently decide (not about their own
 * household or the one it was requested for, not already decided by them, no
 * household-mate already on it). The route turns these into model rows for the
 * stripper; the notifications endpoint just counts them.
 */
export async function eligibleReviewProcessIds(reviewerId: number): Promise<number[]> {
    const reviewer = await loadReviewer(reviewerId);
    if (!reviewer || !canReviewBackgroundChecks(reviewer)) return [];

    const processes = await prisma.orgMembershipProcess.findMany({
        where: { OR: [awaitingBgReview.where, { kind: "PERSON_BG", ...fromWhere("BLOCKED"), subjectPersonId: { not: null } }] },
        orderBy: { stageEnteredAt: "asc" },
        select: {
            id: true,
            status: true,
            requestedForHouseholdId: true,
            subjectPerson: { select: { householdId: true } },
            attestations: { select: { reviewerId: true, result: true, reviewer: { select: { householdId: true } } } },
        },
    });

    return processes
        .filter((p) => {
            if (p.status === "BLOCKED" && rejectionState(p.attestations) !== "waiting") return false; // only the Board moves it on
            if (sharesHousehold(reviewer.householdId, p.subjectPerson?.householdId ?? null)) return false; // subject's household
            if (sharesHousehold(reviewer.householdId, p.requestedForHouseholdId)) return false; // requested household
            if (p.attestations.some((a) => a.reviewerId === reviewer.id)) return false; // already decided
            if (p.attestations.some((a) => sharesHousehold(reviewer.householdId, a.reviewer.householdId))) return false; // shares household with other reviewer
            return true;
        })
        .map((p) => p.id);
}

/** Check reviews this reviewer has approved that have not cleared yet. */
const attestedByAndUncleared = (reviewerId: number): Prisma.OrgMembershipProcessWhereInput => ({
    ...awaitingBgReview.where,
    attestations: { some: { reviewerId } },
});

/**
 * IDs of check reviews this reviewer already approved that are still waiting on a
 * second reviewer. They have left the reviewer's actionable queue; this lets a board
 * member find them again to reset.
 */
export async function attestedUnclearedProcessIds(reviewerId: number): Promise<number[]> {
    const reviewer = await loadReviewer(reviewerId);
    if (!reviewer || !canReviewBackgroundChecks(reviewer)) return [];
    const rows = await prisma.orgMembershipProcess.findMany({ where: attestedByAndUncleared(reviewerId), select: { id: true } });
    return rows.map((r) => r.id);
}

/** IDs of undecided check reviews whose rejection is this reviewer's and whose person's household is not denied — the ones they may change to an approval. */
export async function ownRejectedProcessIds(reviewerId: number): Promise<number[]> {
    const reviewer = await loadReviewer(reviewerId);
    if (!reviewer || !canReviewBackgroundChecks(reviewer)) return [];
    const rows = await prisma.orgMembershipProcess.findMany({
        where: { kind: "PERSON_BG", status: "BLOCKED", attestations: { some: { reviewerId, result: "REJECT" } } },
        select: {
            id: true,
            attestations: { select: { result: true } },
            subjectPerson: { select: { household: { select: { orgMembership: { select: { status: true } } } } } },
        },
    });
    return rows
        .filter((p) => rejectionState(p.attestations) !== "decided" && p.subjectPerson?.household?.orgMembership?.status !== "DENIED")
        .map((p) => p.id);
}

/**
 * Reviewer-scoped badge counts for the Review tab / nav:
 *   - canActOn: check reviews this reviewer may decide right now (green).
 *   - approvedAwaitingSecond: reviews this reviewer already approved that still
 *     wait on a second reviewer (gray). An awaiting review only ever holds
 *     approvals, so "this reviewer has an attestation on it" == "approved by me".
 */
export async function reviewQueueCounts(reviewerId: number): Promise<{ canActOn: number; approvedAwaitingSecond: number }> {
    const reviewer = await loadReviewer(reviewerId);
    if (!reviewer || !canReviewBackgroundChecks(reviewer)) return { canActOn: 0, approvedAwaitingSecond: 0 };
    const [canActOnIds, approvedAwaitingSecond] = await Promise.all([
        eligibleReviewProcessIds(reviewerId),
        prisma.orgMembershipProcess.count({ where: attestedByAndUncleared(reviewerId) }),
    ]);
    return { canActOn: canActOnIds.length, approvedAwaitingSecond };
}

type AttestInput = { result: "APPROVE" | "REJECT"; isMarkedVolunteerFamily?: boolean; note?: string; subjectPersonIds?: number[] };

/**
 * Record a reviewer's decision on a check review. A rejection blocks the review; the
 * second approval clears its person, and a second rejection ends their check date.
 * Whatever the outcome, the households it touches are then
 * settled on their people's standing (settleHouseholdBg).
 *
 * A review opened by a household's consent has no person yet: its first decision,
 * approve or reject, names the one lead of the requested household whose report the
 * reviewer read (`subjectPersonIds`). A later decision may repeat that person or
 * omit them, never name another.
 *
 * The Volunteer Family tick is written straight onto the requested household; the
 * review never stores it.
 */
export async function attest(reviewerId: number, processId: number, input: AttestInput) {
    const reviewer = await loadReviewer(reviewerId);
    if (!reviewer || !canReviewBackgroundChecks(reviewer)) throw new ReviewError("not_reviewer", "You are not a background-check reviewer.");

    const before = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, select: { orgMembershipId: true, subjectPersonId: true, requestedForHouseholdId: true } });
    if (!before) throw new ReviewError("not_found", "Application not found.");
    const lockedSubject = before.subjectPersonId ?? soleId(input.subjectPersonIds);
    const lockedHouseholds = await reviewHouseholds(prisma, { ...before, subjectPersonId: lockedSubject });

    type AttestOutcome = { status: OrgMembershipProcessStatus; approvals?: number; reopened?: true; rejected?: RejectionState; clearance?: ClearanceOutcome; households: number[] };
    const decide = async (tx: TxClient): Promise<AttestOutcome> => {
        await lockReview(tx, lockedHouseholds, [lockedSubject], processId, [reviewer.householdId]);

        const process = await tx.orgMembershipProcess.findUnique({
            where: { id: processId },
            include: { attestations: { include: { reviewer: { select: { householdId: true } } } } },
        });
        if (!process) throw new ReviewError("not_found", "Application not found.");
        const next = reviewStep(process, reviewerId, input.result);
        if (next.step === "refuse") throw new ReviewError(next.code, next.message);
        if (next.step === "switch") {
            await throwIfMoved(tx, process, lockedSubject, lockedHouseholds);
            return switchRejectionToApprove(tx, reviewerId, process, input);
        }

        await throwIfOwnReview(tx, reviewerId, process, { attestation: input.result });
        const naming = process.subjectPersonId === null;
        const subjectPersonId = naming ? await namedSubject(tx, process.requestedForHouseholdId, input.subjectPersonIds) : confirmedSubject(process.subjectPersonId!, input.subjectPersonIds);
        const target = { ...process, subjectPersonId };
        await throwIfMoved(tx, target, lockedSubject, lockedHouseholds);
        if (naming) await throwIfOwnReview(tx, reviewerId, target, { attestation: input.result });
        // A household move locks the household it leaves, so the reviewer can't move while
        // lockReview holds theirs; attesterRefusal refuses a move that committed before the lock.
        const reviewerNow = await tx.person.findUnique({ where: { id: reviewerId }, select: { householdId: true } });
        const refusal = attesterRefusal({ id: reviewerId, householdId: reviewerNow?.householdId ?? null, lockedHouseholdId: reviewer.householdId }, process.attestations);
        if (refusal) throw new ReviewError(refusal.code, refusal.message);

        if (naming) await nameSubject(tx, reviewerId, processId, subjectPersonId);
        if (input.isMarkedVolunteerFamily) await markVolunteerFamily(tx, reviewerId, process.requestedForHouseholdId, processId, subjectPersonId);
        const households = await reviewHouseholds(tx, target);
        // A rejection still lands; an approval would clear a person whose household is denied.
        if (input.result === "APPROVE" && await deniedReviewHousehold(tx, target, households) !== null) {
            throw new ReviewError("wrong_phase", "This household has been denied membership, so its background check cannot be approved.");
        }

        await tx.backgroundCheckAttestation.create({
            data: { processId, reviewerId, subjectPersonId, result: input.result, isMarkedVolunteerFamily: false, note: input.note ?? null },
        });

        const decided = attestOutcome(input.result, { id: subjectPersonId, householdId: await applicantHousehold(tx, target) }, process.attestations);
        // Thrown, not returned, so the transaction rolls back.
        if (decided.outcome === "refuse") throw new ReviewError(decided.code, decided.message);
        if (decided.outcome === "block" || (decided.outcome === "split" && input.result === "REJECT")) {
            const now = new Date();
            const { count } = await tx.orgMembershipProcess.updateMany({ where: { id: processId, ...awaitingBgReview.where }, data: { status: "BLOCKED", stageEnteredAt: now, blockedAt: now } });
            if (!count) throw movedOn();
            await audit(tx, personActor(reviewerId), processId, { status: process.status }, { status: "BLOCKED", reason: "reviewer reject", subjectPersonId, ...(input.note ? { note: input.note } : {}) });
            return { status: "BLOCKED" as const, rejected: process.attestations.length ? "split" : "waiting", households };
        }
        if (decided.outcome === "split") return { status: process.status, rejected: "split", households };
        if (decided.outcome === "reject") {
            await endCheckOnSecondRejection(tx, reviewerId, processId, subjectPersonId);
            return { status: process.status, rejected: "decided", households };
        }

        if (decided.outcome === "wait") return { status: process.status, approvals: decided.approvals, households };
        const clearance = await clearBackgroundCheck(tx, processId, reviewerId, awaitingBgReview);
        return { status: clearance.status, clearance, households };
    };
    const reviewerEmails: number[] = [];
    const rejectedEmails: number[] = [];
    const result = await reviewTransaction(async (tx) => {
        const outcome = await decide(tx);
        await refreshCheckGates(tx, outcome.households);
        if (outcome.reopened) reviewerEmails.push(...await notifyReviewers(tx));
        if (outcome.rejected) rejectedEmails.push(...await notifyBoardCheckRejected(tx, processId, outcome.rejected));
        return outcome;
    });

    // Side effects outside the transaction (a slow/failed send must not roll it back).
    if (result.clearance) await notifyClearanceOutcome(result.clearance);
    await deliverOutbox(reviewerEmails);
    const settled = await settleAfterReview(result.households, { reviewJustCleared: !!result.clearance });
    // One Board email per rejection: settle's paid-application email replaces this one.
    if (settled.includes("paidReject")) await withdrawOutbox(rejectedEmails);
    else await deliverOutbox(rejectedEmails);

    return result.approvals !== undefined ? { status: result.status, approvals: result.approvals } : { status: result.status };
}

/**
 * Settles each household a review outcome touched, returning every step taken. The
 * outcome has committed, so a failure becomes a stuck settle rather than a failed decision.
 */
async function settleAfterReview(householdIds: readonly number[], opts: { reviewJustCleared?: boolean } = {}): Promise<SettleStep[]> {
    const steps: SettleStep[] = [];
    for (const householdId of householdIds) {
        steps.push(...await (await settleModule()).settleAfterEvent(householdId, "review", opts));
    }
    return steps;
}

/** The one lead a first decision names, validated against the requested household's live leads. */
async function namedSubject(tx: TxClient, requestedForHouseholdId: number | null, subjectPersonIds: number[] | undefined): Promise<number> {
    if (requestedForHouseholdId === null) throw new ReviewError("wrong_phase", "This background check names nobody and no household asked for it. Ask the board to reset it.");
    const requested = [...new Set(subjectPersonIds ?? [])];
    if (requested.length !== 1) throw new ReviewError("invalid_subject", "Name the one adult whose background check you reviewed.");
    const candidates = new Set(await liveHouseholdLeadIds(tx, requestedForHouseholdId));
    if (!candidates.has(requested[0])) throw new ReviewError("invalid_subject", "That person is not a household lead on this application.");
    return requested[0];
}

/** The one id a list names, or null when it names none or several. */
function soleId(ids: number[] | undefined): number | null {
    const unique = [...new Set(ids ?? [])];
    return unique.length === 1 ? unique[0] : null;
}

/** A later decision on a named review: it may repeat its person or name nobody, never another. */
function confirmedSubject(subject: number, subjectPersonIds: number[] | undefined): number {
    const requested = [...new Set(subjectPersonIds ?? [])];
    if (requested.length && (requested.length !== 1 || requested[0] !== subject)) {
        throw new ReviewError("invalid_subject", "This review is already about a different adult. Ask the board to reset it if that person is wrong.");
    }
    return subject;
}

/**
 * Fixes the review's person at its first decision. Runs under attest()'s lock on the
 * person's row, so two reviews can't name them at once. A review of their own that
 * already has decisions, is blocked or was sent back keeps them: the reviewer reviews
 * them there. An empty one is closed in favour of this review.
 */
async function nameSubject(tx: TxClient, reviewerId: number, processId: number, subjectPersonId: number) {
    const own = await tx.orgMembershipProcess.findMany({
        where: { kind: "PERSON_BG", subjectPersonId, id: { not: processId }, ...personBgOpen.where },
        select: { id: true, status: true, _count: { select: { attestations: true } } },
    });
    for (const other of own) {
        if (other.status === "BLOCKED" || other._count.attestations > 0 || await reviewHoldsRejection(tx, other.id)) {
            throw new ReviewError("invalid_subject", `This person already has a background-check review of their own (#${other.id}). Review them there.`);
        }
        await tx.$queryRaw`SELECT id FROM "OrgMembershipProcess" WHERE id = ${other.id} FOR UPDATE`;
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: other.id, ...fromWhere("PENDING_BG_REVIEW"), attestations: { none: {} } },
            data: { status: "ARCHIVED", archivedFromStatus: "PENDING_BG_REVIEW", stageEnteredAt: now, archivedAt: now, archivedReason: "REVIEW_CLOSED" },
        });
        if (!count) throw movedOn();
        await audit(tx, personActor(reviewerId), other.id, { status: "PENDING_BG_REVIEW" }, { status: "ARCHIVED", action: "replaced by a check review", replacedByReviewId: processId });
    }
    const { count } = await tx.orgMembershipProcess.updateMany({ where: { id: processId, subjectPersonId: null }, data: { subjectPersonId } });
    if (!count) throw movedOn();
    await audit(tx, personActor(reviewerId), processId, { subjectPersonId: null }, { action: "subject named", subjectPersonId });
}

/**
 * Ruling D: a reviewer's Volunteer Family tick is written on the review's requested
 * household at once, as its own audited change, and only on a review of one of that
 * household's leads. It only ever sets the status; removing it is a Board edit. A denied
 * household's mark can't change, so the tick is skipped there and the decision still lands.
 */
async function markVolunteerFamily(tx: TxClient, reviewerId: number, householdId: number | null, processId: number, subjectPersonId: number) {
    const subject = await tx.person.findUnique({ where: { id: subjectPersonId }, select: { householdId: true, isHouseholdLead: true } });
    const membership = householdId === null ? null : await tx.orgMembership.findUnique({ where: { householdId }, select: { id: true, status: true, isVolunteerFamily: true } });
    const decided = volunteerTick(householdId, subject, membership);
    if (decided.tick === "refuse") throw new ReviewError(decided.code, decided.message);
    if (decided.tick === "skip") return;
    await throwIfOwnHousehold(tx, reviewerId, { householdId: decided.householdId }, { isVolunteerFamily: true });
    await tx.orgMembership.update({ where: { id: decided.membershipId }, data: { isVolunteerFamily: true } });
    await tx.auditLog.create({
        data: {
            ...personActor(reviewerId),
            action: "EDIT",
            tableName: "OrgMembership",
            affectedEntityId: decided.membershipId,
            secondaryAffectedEntity: processId,
            oldData: { isVolunteerFamily: false },
            newData: { isVolunteerFamily: true, via: "background-check review" },
        },
    });
}

/** Refuses a reviewer who is the review's person or in any household its decision touches. */
async function throwIfOwnReview(tx: TxClient, reviewerId: number, process: ReviewTarget, attempted: Prisma.InputJsonObject) {
    const message = "You cannot review a background check for your own household.";
    if (process.subjectPersonId) {
        await throwIfOwnHousehold(tx, reviewerId, { personId: process.subjectPersonId, householdId: await applicantHousehold(tx, process) }, attempted, message);
    }
    for (const householdId of await reviewHouseholds(tx, process)) await throwIfOwnHousehold(tx, reviewerId, { householdId }, attempted, message);
}

/**
 * The rejector of a BLOCKED check review changes their answer to approve. Every
 * attestation goes — their rejection and anyone else's earlier decision, kept only
 * in the audit row — the review returns to waiting, keeping its person, and this
 * approval stands as the first of the two it now needs. Refused on a denied
 * household, as the board reset is. Runs under attest()'s process lock.
 */
async function switchRejectionToApprove(
    tx: TxClient,
    reviewerId: number,
    process: BlockedResetRow & { id: number; orgMembershipId: number | null; subjectPersonId: number | null; requestedForHouseholdId: number | null },
    input: AttestInput,
) {
    const processId = process.id;
    if (process.subjectPersonId === null) throw new ReviewError("wrong_phase", "This rejection names nobody. Ask the board to reset it.");
    const subjectPersonId = confirmedSubject(process.subjectPersonId, input.subjectPersonIds);
    await throwIfOwnReview(tx, reviewerId, process, { attestation: "APPROVE" });
    const households = await reviewHouseholds(tx, process);
    if (await deniedReviewHousehold(tx, process, households) !== null) {
        throw new ReviewError("wrong_phase", "This household has been denied membership, so its background-check review cannot be reopened.");
    }
    if (input.isMarkedVolunteerFamily) await markVolunteerFamily(tx, reviewerId, process.requestedForHouseholdId, processId, subjectPersonId);
    const reviewStatus = blockedResetStatus(process, false);

    const attestations = await tx.backgroundCheckAttestation.findMany({ where: { processId }, orderBy: { id: "asc" } });
    await tx.backgroundCheckAttestation.deleteMany({ where: { processId } });
    const { count } = await tx.orgMembershipProcess.updateMany({
        where: { id: processId, ...fromWhere("BLOCKED") },
        data: { status: reviewStatus, bgClearedAt: null, blockedAt: null, stageEnteredAt: new Date() },
    });
    if (!count) throw movedOn();
    await tx.backgroundCheckAttestation.create({
        data: { processId, reviewerId, subjectPersonId, result: "APPROVE", isMarkedVolunteerFamily: false, note: input.note ?? null },
    });
    await audit(tx, personActor(reviewerId), processId, { status: "BLOCKED", attestations }, { status: reviewStatus, action: "rejector changed to approve" });
    return { status: reviewStatus, approvals: 1, reopened: true as const, households };
}

/**
 * A reviewer withdraws their own APPROVE while the review still waits on its
 * second reviewer. The person the review names stays named: only the Board's
 * wrong-person reset clears it. A REJECT is not undoable — it blocked the review,
 * and moving that on is a board reset.
 */
export async function undoOwnApproval(reviewerId: number, processId: number, reason: string) {
    await prisma.$transaction(async (tx) => {
        // Same lock as attest(): a concurrent second approval either clears first (and this refuses) or waits.
        await tx.$queryRaw`SELECT id FROM "OrgMembershipProcess" WHERE id = ${processId} FOR UPDATE`;
        const process = await tx.orgMembershipProcess.findUnique({ where: { id: processId }, include: { attestations: true } });
        if (!process) throw new ReviewError("not_found", "Application not found.");
        const found = process.attestations.find((a) => a.reviewerId === reviewerId);
        const refusal = undoRefusal(process, found?.result ?? null);
        if (refusal) throw new ReviewError(refusal.code, refusal.message);
        const own = found!; // undoRefusal refuses a reviewer with no attestation
        await tx.backgroundCheckAttestation.delete({ where: { id: own.id } });
        await tx.auditLog.create({
            data: {
                ...personActor(reviewerId),
                action: "DELETE",
                tableName: "BackgroundCheckAttestation",
                affectedEntityId: own.id,
                secondaryAffectedEntity: processId,
                oldData: {
                    processId: own.processId,
                    reviewerId: own.reviewerId,
                    subjectPersonId: own.subjectPersonId,
                    result: own.result,
                    note: own.note,
                    isMarkedVolunteerFamily: own.isMarkedVolunteerFamily,
                    createdAt: own.createdAt,
                },
                newData: { reason, action: "reviewer undo" },
            },
        });
    });
}

/**
 * A reviewer or Board member dismisses a check review opened by mistake: it undoes
 * the "check started" mark and decides nothing. Allowed only on a review waiting
 * with the check started, no attestation, and no rejection held (`reviewHoldsRejection`),
 * under the same household bar as every act on a review. A review the mark created,
 * or one naming nobody, is closed; one that existed before the mark only loses the
 * flag, so the check its person owes stays open. Runs under attest()'s process lock.
 */
export async function dismissCheckStarted(processId: number, actorId: number, rawReason: string) {
    const reason = rawReason.trim();
    if (!reason) throw new ReviewError("invalid_input", "A reason is required.");
    const actor = await loadReviewer(actorId);
    if (!actor || !canReviewBackgroundChecks(actor)) throw new ReviewError("not_reviewer", "Only a background-check reviewer or board member can dismiss a check review.");

    const before = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, select: { orgMembershipId: true, subjectPersonId: true, requestedForHouseholdId: true } });
    if (!before) throw new ReviewError("not_found", "Check review not found.");
    const lockedHouseholds = await reviewHouseholds(prisma, before);

    const households = await reviewTransaction(async (tx) => {
        // The households' membership rows before the review: the gate's writer below takes them.
        await lockAndFindDeniedHousehold(tx, lockedHouseholds);
        await tx.$queryRaw`SELECT id FROM "OrgMembershipProcess" WHERE id = ${processId} FOR UPDATE`;
        const process = await tx.orgMembershipProcess.findUnique({ where: { id: processId }, include: { _count: { select: { attestations: true } } } });
        if (!process || process.kind !== "PERSON_BG") throw new ReviewError("not_found", "Check review not found.");
        await throwIfMoved(tx, process, before.subjectPersonId, lockedHouseholds);
        if (!awaitingBgReview.has({ kind: process.kind, status: process.status, bgConsentAt: !!process.bgConsentAt, bgClearedAt: !!process.bgClearedAt })) {
            throw new ReviewError("wrong_phase", "Only a check review waiting with the check started can be dismissed.");
        }
        if (process._count.attestations > 0) throw new ReviewError("wrong_phase", "This check review has a decision on it, so it cannot be dismissed.");
        if (await reviewHoldsRejection(tx, processId)) throw new ReviewError("wrong_phase", "This check review was sent back after a rejection, so it cannot be dismissed.");
        await throwIfOwnReview(tx, actorId, process, { dismiss: "check started" });

        const created = await tx.auditLog.findFirst({
            where: { tableName: "OrgMembershipProcess", affectedEntityId: processId, action: "CREATE" },
            select: { newData: true },
        });
        const closes = process.subjectPersonId === null || jsonField(created?.newData ?? null, "checkStarted") === true;
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: processId, ...awaitingBgReview.where },
            data: closes
                ? { status: "ARCHIVED", archivedFromStatus: "PENDING_BG_REVIEW", stageEnteredAt: now, archivedAt: now, archivedReason: "REVIEW_CLOSED" }
                : { bgConsentAt: null },
        });
        if (!count) throw movedOn();
        await audit(
            tx,
            personActor(actorId),
            processId,
            { status: process.status, checkStarted: true },
            { checkStarted: false, action: "dismissed: opened by mistake", reason, ...(closes ? { status: "ARCHIVED" } : {}) },
        );
        await refreshCheckGates(tx, lockedHouseholds);
        return lockedHouseholds;
    });
    await settleAfterReview(households);
}

/**
 * A check review's second approval: stamps its person's lastBackgroundCheck and
 * resolves the review. settleHouseholdBg moves the households after commit. The
 * caller has already refused an approval when the person's household is denied.
 * Must run inside a tx holding a FOR UPDATE lock on the process row; `expected` is the
 * state the caller expects the process to still be in, re-checked here.
 */
export async function clearBackgroundCheck(
    tx: TxClient,
    processId: number,
    actorId: number,
    expected: { where: Prisma.OrgMembershipProcessWhereInput },
): Promise<ClearanceOutcome> {
    const process = await tx.orgMembershipProcess.findFirst({
        where: { id: processId, ...expected.where },
        include: { attestations: true },
    });
    if (!process) throw movedOn();
    if (process.kind !== "PERSON_BG") throw new ReviewError("wrong_phase", "Only a check review clears a background check.");
    if (!process.subjectPersonId) throw new ReviewError("wrong_phase", "This background check names nobody, so it cannot clear.");
    const now = new Date();
    const clearedOn = await orgToday(now, tx);
    const subject = { personId: process.subjectPersonId, householdId: await applicantHousehold(tx, process) };
    await throwIfOwnHousehold(tx, actorId, subject, { lastBackgroundCheck: clearedOn.toISOString() });
    await recordBackgroundCheck(tx, process.subjectPersonId, clearedOn);
    const { count } = await tx.orgMembershipProcess.updateMany({ where: { id: processId, ...expected.where }, data: { bgClearedAt: now, status: "ACTIVE", stageEnteredAt: now } });
    if (!count) throw movedOn();
    await audit(tx, personActor(actorId), processId, { status: process.status }, { status: "ACTIVE", bgCleared: true, subjectPersonId: process.subjectPersonId });
    return { status: "ACTIVE", activated: false, processId, householdId: null, isInitial: false };
}

const SECOND_REJECTION = "second rejection";

/**
 * A check review's second rejection: ends its person's check date. The audit row keeps
 * that date and both decisions, and `giveBackEndedCheck` reads the date from it. Runs
 * under the review's locks, its person's included.
 */
async function endCheckOnSecondRejection(tx: TxClient, actorId: number, processId: number, personId: number) {
    const { lastBackgroundCheck } = await tx.person.findUniqueOrThrow({ where: { id: personId }, select: { lastBackgroundCheck: true } });
    const attestations = await tx.backgroundCheckAttestation.findMany({ where: { processId }, orderBy: { id: "asc" } });
    await endBackgroundCheck(tx, personId);
    await audit(
        tx,
        personActor(actorId),
        processId,
        { lastBackgroundCheck: lastBackgroundCheck && isoDay(lastBackgroundCheck as CalendarDay) },
        { lastBackgroundCheck: null, action: SECOND_REJECTION, subjectPersonId: personId, attestations },
    );
}

/**
 * Gives a review's person back the check date its second rejection ended, when the
 * review stops being decided: `decisions` are those it held until now. Returns the date
 * given back, for the audit row, or null when there is none or the person holds a date
 * from elsewhere. The caller holds the person's row lock.
 */
export async function giveBackEndedCheck(tx: TxClient, processId: number, personId: number | null, decisions: Parameters<typeof rejectionState>[0]): Promise<string | null> {
    if (personId === null || rejectionState(decisions) !== "decided") return null;
    const ended = await tx.auditLog.findFirst({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: processId, newData: { path: ["action"], equals: SECOND_REJECTION } },
        orderBy: { id: "desc" },
        select: { oldData: true },
    });
    const value = jsonField(ended?.oldData ?? null, "lastBackgroundCheck");
    const day = typeof value === "string" ? parseDay(value) : null;
    const person = await tx.person.findUnique({ where: { id: personId }, select: { lastBackgroundCheck: true } });
    if (!day || !person || person.lastBackgroundCheck) return null;
    await recordBackgroundCheck(tx, personId, day);
    return isoDay(day);
}

/** An unlocked writer (archive) can still move the row between the locked read and the write. */
function movedOn() {
    return new ReviewError("wrong_phase", "This application changed while it was being reviewed. Reload and try again.");
}

/** Throws a SelfGrantRefusedError when the actor is the subject or shares its household; run it inside `reviewTransaction`. */
async function throwIfOwnHousehold(tx: TxClient, actorId: number, subject: GrantSubject, attempted: Prisma.InputJsonObject, message = SELF_GRANT_REFUSAL_MESSAGE) {
    const refusal = await findSelfGrantRefusal(tx, actorId, subject, { table: "Person", attempted });
    if (refusal) throw new SelfGrantRefusedError(refusal, message);
}

/** What a clearance settled to, for the sends that run after the transaction commits. */
export type ClearanceOutcome = {
    status: OrgMembershipProcessStatus;
    activated: boolean;
    processId: number;
    householdId: number | null;
    isInitial: boolean;
    /** Set when the paid order was refunded: held unactivated, and the board is owed an item. */
    refunded?: { shopifyOrderId: string };
};

/**
 * The email a clearance owes its household, written through `db` in the clearance's
 * transaction: congrats on activation, else the payment-open notice (`paymentOpen` picks
 * which). A refunded order, or a check review with no household, emails no one.
 */
export async function clearanceEmails(db: DbClient, outcome: ClearanceOutcome, paymentOpen: PaymentOpenNotice): Promise<number[]> {
    const { refunded, householdId } = outcome;
    if (refunded || !householdId) return [];
    if (outcome.activated) return enqueueCongrats(db, householdId, outcome.isInitial);
    // Household process cleared into PENDING_PAYMENT — tell the family payment is open.
    return enqueueToHouseholdLeads(db, householdId, paymentOpen, { actionLink: `${config.baseUrl()}/membership` });
}

/**
 * Which payment-open notice a clearance sends: `membership.paymentOpen` when a review
 * completed, `membership.paymentOpenExistingCheck` when a check the household already held
 * was recognised and no reviewer read anything.
 */
export type PaymentOpenNotice = "membership.paymentOpen" | "membership.paymentOpenExistingCheck";

/**
 * The steps every clearance owes after it commits: the board item for a refunded
 * order, else the new-member triggers on an INITIAL activation. Never throws. A failed
 * raise or trigger becomes a stuck item on the Problems list (runClearanceStep). Its
 * email is written with the clearance (`clearanceEmails`).
 */
export async function notifyClearanceOutcome(outcome: ClearanceOutcome) {
    const { refunded, processId, householdId } = outcome;
    const asOf = new Date();
    if (refunded) {
        await runClearanceStep("REFUNDED_ORDER_RAISE", { processId, householdId, shopifyOrderId: refunded.shopifyOrderId, asOf });
        return;
    }
    // Trigger C: a brand-new (INITIAL) member just activated — open PERSON_BG
    // for any program-attached ≥18 person in the household, and the agreement
    // side, where an adult child signs their own.
    if (outcome.activated && householdId && outcome.isInitial) {
        await runClearanceStep("PERSON_BG_TRIGGER", { processId, householdId, shopifyOrderId: null, asOf });
        await runClearanceStep("PERSON_AGREEMENT_TRIGGER", { processId, householdId, shopifyOrderId: null, asOf });
    }
}

/**
 * The designations whose address matches any household-lead email, under the shared
 * Gmail/+tag-aware canonicalization. Pure, so the money-path match rule is
 * unit-testable without a DB. DRIVES THE MEMBERSHIP FEE via isVolunteerFamily.
 */
export function matchingVolunteerDesignations<D extends { email: string }>(parentEmails: string[], designations: D[]): D[] {
    const parents = new Set(parentEmails.map(canonicalizeEmail));
    return designations.filter((d) => parents.has(canonicalizeEmail(d.email)));
}

/**
 * Marks the household Volunteer Family when a lead's sign-in-verified address is
 * designated, and uses those designations up in the same transaction, each removal
 * audited, so a mark the Board later switches off stays off. Never clears the mark.
 * Runs at every PENDING_PAYMENT transition (external advance, fresh-check intake
 * shortcut, fresh-check renewal) and at clearance, so the membership fee sees it
 * before the check clears.
 * Not a self-grant site: designations are guarded where written.
 */
export async function applyVolunteerFamilyStatus(tx: TxClient, orgMembershipId: number, householdId: number, actor: AuditActor) {
    const parents = await tx.person.findMany({ where: { ...householdLeadsWhere(householdId), email: { not: null }, ...SIGN_IN_VERIFIED_PERSON }, select: { email: true } });
    if (!parents.length) return;
    const designations = await tx.volunteerDesignation.findMany({ select: { id: true, email: true } });
    const used = matchingVolunteerDesignations(parents.map((p) => p.email!), designations);
    if (!used.length) return;
    await tx.orgMembership.update({ where: { id: orgMembershipId }, data: { isVolunteerFamily: true } });
    for (const d of used) {
        const { count } = await tx.volunteerDesignation.deleteMany({ where: { id: d.id } });
        if (!count) continue;
        await recordAudit(tx, actor, {
            action: "DELETE",
            tableName: "VolunteerDesignation",
            affectedEntityId: d.id,
            secondaryAffectedEntity: householdId,
            oldData: { email: d.email },
            newData: { reason: "marked the household Volunteer Family" },
        });
    }
}

/**
 * Board reset of a check review, with a written reason: zero attestations, ready for
 * two new approvals. It reaches a review that is BLOCKED **or** still in progress — an
 * accidental first approval is the same "restart this review". A review that has
 * already CLEARED is out of reach: its stamp and the mail it sent have fanned out. A
 * check date two rejections ended comes back with the reset.
 * The board never clears a check itself.
 *
 * The person the review names stays named, except on the wrong-person reset
 * (`wrongPerson`), which only a review requested by a household takes: it returns to
 * no person, and the next first decision names again. `closeAsWrongPerson` closes
 * the review instead (closeAsWrongPerson below).
 *
 * A household application blocked by a household attestation before cutover is still
 * reset here; one in review is not, because nothing reviews it now.
 */
export async function boardResetReview(processId: number, actorId: number, opts: { reason: string; wrongPerson?: boolean; closeAsWrongPerson?: boolean }) {
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
    if (!process) throw new ReviewError("not_found", "Application not found.");
    if (opts.closeAsWrongPerson) return closeAsWrongPerson(process, actorId, opts.reason);
    const blockedByReview = process.kind !== "PERSON_BG" && process.status === "BLOCKED" && await (await settleModule()).blockedByCheckReview(prisma, processId);
    const refusal = resetRequestRefusal(process, blockedByReview, !!opts.wrongPerson);
    if (refusal) throw new ReviewError(refusal.code, refusal.message);

    const households = await boardReviewHouseholds(process, actorId, "reset");

    const emails: number[] = [];
    const status = await reviewTransaction(async (tx) => {
        // The process lock is attest()'s: without it a concurrent second attestation could
        // clear the check between the phase test and the delete, leaving a cleared process
        // with no attestations behind it.
        await lockReview(tx, households, [process.subjectPersonId], processId);
        const fresh = await tx.orgMembershipProcess.findUnique({ where: { id: processId }, select: { status: true, kind: true, paidAt: true, bgConsentAt: true, bgClearedAt: true, contractSignedAt: true, subjectPersonId: true, orgMembershipId: true, requestedForHouseholdId: true } });
        if (!fresh) throw new ReviewError("not_found", "Application not found.");
        await throwIfMoved(tx, fresh, process.subjectPersonId, households);
        // A wrong-person reset leaves the review naming nobody for the household that asked for it.
        await throwIfDenied(tx, opts.wrongPerson ? { ...fresh, subjectPersonId: null } : fresh, households, "reset");
        await throwIfActorJoined(tx, actorId, households, "reset");
        const blocked = fresh.status === "BLOCKED";
        const target = resetTarget(fresh, blocked && await applicationCheckStarted(tx, process.orgMembershipId), !!opts.wrongPerson);
        if (!target.ok) throw new ReviewError(target.code, target.message);
        const { status: reviewStatus, clearsSubject } = target;
        // The deleted attestations, a rejection and its note included, live on only in the audit row.
        const attestations = await tx.backgroundCheckAttestation.findMany({ where: { processId }, orderBy: { id: "asc" } });
        await tx.backgroundCheckAttestation.deleteMany({ where: { processId } });
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: processId, ...(blocked ? fromWhere("BLOCKED") : awaitingBgReview.where) },
            data: { status: reviewStatus, bgClearedAt: null, blockedAt: null, stageEnteredAt: new Date(), ...(clearsSubject ? { subjectPersonId: null } : {}) },
        });
        if (!count) throw movedOn();
        const checkDateGivenBack = await giveBackEndedCheck(tx, processId, fresh.subjectPersonId, attestations);
        await refreshCheckGates(tx, households);
        await audit(
            tx,
            personActor(actorId),
            processId,
            { status: fresh.status, attestations, ...(clearsSubject ? { subjectPersonId: fresh.subjectPersonId } : {}) },
            { status: reviewStatus, action: "board reset", reason: opts.reason, ...(clearsSubject ? { subjectPersonId: null } : {}), ...(checkDateGivenBack ? { checkDateGivenBack } : {}) },
        );
        emails.push(...await notifyReviewers(tx));
        return reviewStatus;
    });
    await deliverOutbox(emails);
    await settleAfterReview(households);
    return { status };
}

/**
 * The households a Board act on a review touches, refusing an actor in any of them:
 * else they could wipe their family's failed background check, the very thing
 * attest()'s same-household gate forbids.
 */
async function boardReviewHouseholds(process: ReviewTarget, actorId: number, override: BoardOverride): Promise<number[]> {
    const households = await reviewHouseholds(prisma, process);
    for (const householdId of households) {
        if (await refuseSelfGrant(prisma, actorId, { householdId }, { table: "Person", attempted: { override } })) {
            throw new ReviewError("same_household_applicant", boardOverrideRefusal(override));
        }
    }
    return households;
}

type BoardOverride = "reset" | "close" | "reopen";

const boardOverrideRefusal = (override: BoardOverride) => `You cannot ${override} your own household's review — someone outside your household must.`;

/** boardReviewHouseholds' bar ran before the lock; re-run it on the actor under the household locks a move into these households takes. */
async function throwIfActorJoined(tx: TxClient, actorId: number, households: number[], override: BoardOverride) {
    await lockHouseholdRows(tx, households);
    for (const householdId of households) {
        const refusal = await findSelfGrantRefusal(tx, actorId, { householdId }, { table: "Person", attempted: { override } });
        if (refusal) throw new SelfGrantRefusedError(refusal, boardOverrideRefusal(override));
    }
}

/**
 * The denied household that freezes a review, if any. A named review follows its
 * person, so only their current household's denial counts; one naming nobody counts
 * every household it touches.
 */
async function deniedReviewHousehold(tx: TxClient, review: ReviewTarget, households: number[]): Promise<number | null> {
    const judged = review.subjectPersonId === null ? households : [await applicantHousehold(tx, review)].filter((id): id is number => id !== null);
    return lockAndFindDeniedHousehold(tx, judged);
}

async function throwIfDenied(tx: TxClient, review: ReviewTarget, households: number[], verb: Parameters<typeof deniedReviewRefusal>[0]) {
    if (await deniedReviewHousehold(tx, review, households) !== null) {
        throw new ReviewError("wrong_phase", deniedReviewRefusal(verb));
    }
}

const WRONG_PERSON_REOPEN = "reopened: closed as opened for the wrong person";

/**
 * B27: the Board closes an open check review opened for the wrong person. It goes to
 * ARCHIVED from where it stands, its attestations and person kept, so its rejection
 * stays on record but no longer counts: standing reads only open reviews, and a check
 * date two rejections ended comes back.
 */
async function closeAsWrongPerson(process: OrgMembershipProcess, actorId: number, rawReason: string) {
    const reason = rawReason.trim();
    if (!reason) throw new ReviewError("invalid_input", "A reason is required.");
    if (process.kind !== "PERSON_BG") throw new ReviewError("invalid_input", "Only a check review can be closed as opened for the wrong person.");
    const processId = process.id;
    const households = await boardReviewHouseholds(process, actorId, "close");
    await reviewTransaction(async (tx) => {
        await lockReview(tx, households, [process.subjectPersonId], processId);
        const fresh = await tx.orgMembershipProcess.findUnique({ where: { id: processId }, select: { status: true, orgMembershipId: true, subjectPersonId: true, requestedForHouseholdId: true } });
        if (!fresh) throw new ReviewError("not_found", "Application not found.");
        await throwIfMoved(tx, fresh, process.subjectPersonId, households);
        await throwIfDenied(tx, fresh, households, "closed");
        await throwIfActorJoined(tx, actorId, households, "close");
        if (!personBgOpen.has({ status: fresh.status })) throw new ReviewError("wrong_phase", "Only an open check review can be closed as opened for the wrong person.");
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: processId, ...fromWhere(fresh.status) },
            data: { status: "ARCHIVED", archivedFromStatus: fresh.status, stageEnteredAt: now, archivedAt: now, archivedReason: "WRONG_PERSON" },
        });
        if (!count) throw movedOn();
        const decisions = await tx.backgroundCheckAttestation.findMany({ where: { processId }, select: { result: true } });
        const checkDateGivenBack = await giveBackEndedCheck(tx, processId, fresh.subjectPersonId, decisions);
        await refreshCheckGates(tx, households);
        await audit(tx, personActor(actorId), processId, { status: fresh.status }, { status: "ARCHIVED", action: WRONG_PERSON_CLOSE, reason, ...(checkDateGivenBack ? { checkDateGivenBack } : {}) });
    });
    await settleAfterReview(households);
    return { status: "ARCHIVED" as const };
}

/** When the review was last closed, if that close was the Board's wrong-person close; else null. */
export async function wrongPersonClosedAt(db: DbClient, processId: number): Promise<Date | null> {
    const close = await db.auditLog.findFirst({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: processId, newData: { path: ["status"], equals: "ARCHIVED" } },
        orderBy: { id: "desc" },
        select: { timestamp: true, newData: true },
    });
    return lastWrongPersonClose(close ? [close] : [])?.timestamp ?? null;
}

/**
 * B27: the Board reopens a review it closed as opened for the wrong person, with a
 * written reason. It returns to the status it was closed from, its rejection counting
 * again and, with two, its person's check date ended again. Refused when anyone it would count against (`reopenPeople`), or for an
 * unnamed review the household that asked for it, has had another check review opened
 * or cleared since the close or holds an open one, or holds a check date on or after
 * the close's day (the date has no time): that check has settled what this one was for.
 */
export async function boardReopenWrongPersonClose(processId: number, actorId: number, rawReason: string) {
    const reason = rawReason.trim();
    if (!reason) throw new ReviewError("invalid_input", "A reason is required.");
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
    if (!process || process.kind !== "PERSON_BG") throw new ReviewError("not_found", "Check review not found.");
    const households = await boardReviewHouseholds(process, actorId, "reopen");
    const lockedPeople = await reopenPeople(prisma, processId, process.subjectPersonId, process.subjectPersonId === null ? process.requestedForHouseholdId : null);

    const status = await reviewTransaction(async (tx) => {
        // The people's locks are the ones openPersonBg takes, so no new review opens for them meanwhile.
        await lockReview(tx, households, lockedPeople, processId);
        const fresh = await tx.orgMembershipProcess.findUnique({
            where: { id: processId },
            select: { status: true, archivedFromStatus: true, orgMembershipId: true, subjectPersonId: true, requestedForHouseholdId: true },
        });
        const closedAt = fresh?.status === "ARCHIVED" ? await wrongPersonClosedAt(tx, processId) : null;
        const target = fresh?.archivedFromStatus;
        if (!fresh || !closedAt || !target || !personBgOpen.has({ status: target })) {
            throw new ReviewError("wrong_phase", "Only a check review the Board closed as opened for the wrong person can be reopened here.");
        }
        const unnamedFor = fresh.subjectPersonId === null ? fresh.requestedForHouseholdId : null;
        const people = await reopenPeople(tx, processId, fresh.subjectPersonId, unnamedFor);
        if (people.join() !== lockedPeople.join()) throw movedOn();
        await throwIfMoved(tx, fresh, process.subjectPersonId, households);
        await throwIfDenied(tx, fresh, households, "reopened");
        await throwIfActorJoined(tx, actorId, households, "reopen");
        const later = await tx.orgMembershipProcess.findFirst({
            where: {
                kind: "PERSON_BG",
                id: { not: processId },
                AND: [
                    { OR: [{ subjectPersonId: { in: people } }, ...(unnamedFor !== null ? [{ requestedForHouseholdId: unnamedFor }] : [])] },
                    { OR: [personBgOpen.where, { createdAt: { gt: closedAt } }, { bgClearedAt: { gt: closedAt } }] },
                ],
            },
            select: { id: true },
        });
        const cleared = await tx.person.findMany({ where: { id: { in: people }, lastBackgroundCheck: { not: null } }, select: { lastBackgroundCheck: true } });
        const closedOn = await orgToday(closedAt, tx);
        const refusal = reopenRefusal(later?.id ?? null, cleared.map((p) => p.lastBackgroundCheck), closedOn);
        if (refusal) throw new ReviewError(refusal.code, refusal.message);
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: processId, ...fromWhere("ARCHIVED") },
            data: { status: target, archivedFromStatus: null, stageEnteredAt: new Date(), archivedAt: null, archivedReason: null },
        });
        if (!count) throw movedOn();
        const decisions = await tx.backgroundCheckAttestation.findMany({ where: { processId }, select: { result: true } });
        if (fresh.subjectPersonId !== null && rejectionState(decisions) === "decided") await endCheckOnSecondRejection(tx, actorId, processId, fresh.subjectPersonId);
        await refreshCheckGates(tx, households);
        await audit(tx, personActor(actorId), processId, { status: "ARCHIVED" }, { status: target, unarchived: true, action: WRONG_PERSON_REOPEN, reason });
        return target;
    });
    await settleAfterReview(households);
    return { status };
}

/**
 * Whoever a reopened review would count against: its person, anyone a wrong-person
 * reset cleared off it (they keep its rejection), and for an unnamed review the leads
 * of the household that asked for it, sorted.
 */
async function reopenPeople(tx: DbClient, processId: number, subjectPersonId: number | null, unnamedFor: number | null): Promise<number[]> {
    const rows = await tx.auditLog.findMany({ where: { tableName: "OrgMembershipProcess", affectedEntityId: processId }, select: { oldData: true, newData: true } });
    const held = rows.filter((r) => jsonField(r.newData, "subjectPersonId") === null).map((r) => jsonField(r.oldData, "subjectPersonId"));
    const leads = unnamedFor === null ? [] : await liveHouseholdLeadIds(tx, unnamedFor);
    const ids = [subjectPersonId, ...held, ...leads].filter((id): id is number => typeof id === "number");
    return [...new Set(ids)].sort((a, b) => a - b);
}

/** Locks the rows a review act reads, in the order lib/lockOrder.ts states. */
async function lockReview(tx: TxClient, households: number[], people: (number | null)[], processId: number, otherHouseholds: (number | null)[] = []) {
    await lockAndFindDeniedHousehold(tx, households);
    await lockHouseholdRows(tx, [...households, ...otherHouseholds.filter((id): id is number => id !== null)]);
    await lockPersonRows(tx, people);
    await lockProcessRows(tx, [processId]);
}

/** The locks were chosen before they were taken; refuse if the review's person or households have changed since. */
export async function throwIfMoved(tx: TxClient, fresh: ReviewTarget, lockedSubject: number | null, lockedHouseholds: number[]) {
    if (fresh.subjectPersonId !== lockedSubject) throw movedOn();
    const now = await reviewHouseholds(tx, fresh);
    if (now.length !== lockedHouseholds.length || now.some((id) => !lockedHouseholds.includes(id))) throw movedOn();
}

/** `householdCheckStarted` for a household application's own household; false for a check review. */
async function applicationCheckStarted(db: DbClient, orgMembershipId: number | null): Promise<boolean> {
    if (orgMembershipId === null) return false;
    const membership = await db.orgMembership.findUnique({ where: { id: orgMembershipId }, select: { householdId: true } });
    return !!membership && householdCheckStarted(db, membership.householdId);
}

function audit(db: DbClient, actor: AuditActor, processId: number, oldData: object, newData: object) {
    return db.auditLog.create({
        data: {
            ...actor,
            action: "EDIT",
            tableName: "OrgMembershipProcess",
            affectedEntityId: processId,
            oldData,
            newData,
        },
    });
}
