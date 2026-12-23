import type { CloseReason, OrgMembershipProcess, OrgMembershipProcessKind } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { ReviewError, applicantHousehold, reviewHouseholds, throwIfMoved, wrongPersonClosedAt } from "@/lib/membership/review";
import { reviewHoldsRejection } from "@/lib/membership/checkStanding";
import { CLOSABLE_STATUSES, DENY_CLOSE_REASON, HOUSEHOLD_CLOSABLE_STATUSES, RESTORABLE_STATUSES, fromWhere, openProcess } from "@/lib/membership/lifecycle";
import { advanceExternalIfComplete, pickUpMissedSignature } from "@/lib/membership/external";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { personActor, type AuditActor } from "@/lib/auditActor";
import { type DbClient, type TxClient } from "@/lib/db-client";
import { lockHouseholdRows } from "@/lib/household/archiveGuard";
import { lockProcessRows } from "@/lib/lockOrder";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { membershipYearEnded, membershipYearLabel, reopenYearRefusal } from "@/lib/programYear";
import { orgToday } from "@/lib/appSettings";
import { closePlanRequest, lockPaymentRows, markPayingRowRefundOwed } from "@/lib/membership/paymentRows";

// Loaded on use: settleHouseholdBg imports review.ts, and a static import closes that cycle at load.
const settleModule = () => import("@/lib/membership/settleHouseholdBg");

// Code says "archive"; the board sees "Close application" / "Reopen". "Archive" is
// reserved for archiving a household.

/** Refuses an actor in any of `households`, the ones the process touches: its applicant's and, for a check review, the one it was requested for. */
async function assertNoConflict(db: DbClient, process: OrgMembershipProcess, households: number[], actorId: number, verb: "close" | "reopen") {
    for (const householdId of households) {
        if (await hasHouseholdConflict(db, actorId, householdId)) {
            const what = process.kind === "PERSON_BG" ? "the check review of someone in your own household" : "your own household's application";
            throw new ReviewError("same_household_applicant", `You cannot ${verb} ${what} — someone outside your household must.`);
        }
    }
}

/**
 * assertNoConflict again under the household locks a move out of or into these households takes,
 * so an actor who joined since the first check is refused, and so is a subject who moved since `households` was read.
 */
async function lockAndAssertNoConflict(tx: TxClient, process: OrgMembershipProcess, households: number[], actorId: number, verb: "close" | "reopen") {
    await lockHouseholdRows(tx, households);
    await throwIfMoved(tx, process, process.subjectPersonId, households);
    await assertNoConflict(tx, process, households, actorId, verb);
}

/** Why a status can't be closed, or null when it can. Close is for long-idle, unpaid applications. */
export function closeRefusal(process: Pick<OrgMembershipProcess, "status" | "paidAt">): string | null {
    if (process.status === "ACTIVE") return "A completed membership cannot be closed.";
    if (process.status === "BLOCKED") return "A blocked application cannot be closed. Reset it for re-review, or clear it with a board override.";
    if (process.paidAt) return "This application has a payment recorded. Refund it in Shopify and record the refund first, then close it.";
    if (!(CLOSABLE_STATUSES as readonly string[]).includes(process.status)) return "This application cannot be closed from its current step.";
    return null;
}

/** A check review that still carries a rejection would lose it on closing. */
async function throwIfHoldsRejection(db: DbClient, process: OrgMembershipProcess) {
    if (process.kind === "PERSON_BG" && await reviewHoldsRejection(db, process.id)) {
        throw new ReviewError("wrong_phase", "This check review still carries a rejection, so it cannot be closed. It needs a decision from two new reviewers.");
    }
}

/**
 * Board "Close application": moves a long-idle, unpaid application to ARCHIVED so it
 * drops off every live list. The step it was closed from is captured on the row
 * (`archivedFromStatus`) in the same write; who/when go to AuditLog. Closing an
 * already-closed application is a no-op. The households it touches are then settled,
 * as after a Dismiss or a Reopen.
 *
 * The Zoho signing request stays live on purpose: Zoho charges per request, so
 * close/reopen never recall or recreate one. The webhook ignores a closed application,
 * so a signature that lands while closed is asked of Zoho at Reopen, or at "Resume
 * signing" if Zoho is down then, with no new request.
 */
export async function archiveApplication(processId: number, actorId: number) {
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
    if (!process) throw new ReviewError("not_found", "Application not found.");
    if (process.status === "ARCHIVED") return { status: "ARCHIVED" as const };
    const households = await reviewHouseholds(prisma, process);
    await assertNoConflict(prisma, process, households, actorId, "close");
    const refusal = closeRefusal(process);
    if (refusal) throw new ReviewError("wrong_phase", refusal);
    await throwIfHoldsRejection(prisma, process);

    const isReview = process.kind === "PERSON_BG";
    const closed = await prisma.$transaction(async (tx) => {
        // A check review's close moves its households' gates, whose writer takes their membership rows first.
        if (isReview) await lockAndFindDeniedHousehold(tx, households);
        await lockAndAssertNoConflict(tx, process, households, actorId, "close");
        // Under attest()'s process lock: a reject and a Board reset since the read leave the
        // status as read but hold a rejection, which the status CAS below cannot see.
        await lockProcessRows(tx, [processId]);
        await throwIfHoldsRejection(tx, process);
        // CAS on the status just read, still unpaid: a payment or a status change since
        // the read refuses instead of closing a paid or blocked row.
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: processId, ...fromWhere(process.status), paidAt: null },
            data: { status: "ARCHIVED", archivedFromStatus: process.status, stageEnteredAt: now, isPaymentPlanRequested: false, archivedAt: now, archivedReason: boardCloseReason(process.kind) },
        });
        if (count !== 1) {
            // A concurrent close of this application won; it wrote the audit row and settles.
            const now = await tx.orgMembershipProcess.findUnique({ where: { id: processId }, select: { status: true } });
            if (now?.status === "ARCHIVED") return false;
            throw new ReviewError("wrong_phase", "This application changed while you were looking at it. Reload and try again.");
        }
        await closePlanRequest(tx, processId, "WITHDRAWN", { decidedBy: actorId, decidedAt: now, reason: null });
        await copySigningToRequests(tx, [processId], "BOARD");
        if (isReview) await refreshCheckGates(tx, households);
        await tx.auditLog.create({
            data: {
                ...personActor(actorId),
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: processId,
                oldData: { status: process.status },
                newData: { status: "ARCHIVED" },
            },
        });
        return true;
    });
    if (closed) {
        const { settleAfterEvent } = await settleModule();
        for (const id of await reviewHouseholds(prisma, process)) {
            await settleAfterEvent(id, "close", {}, { processId });
        }
    }
    return { status: "ARCHIVED" as const };
}

const HOUSEHOLD_KINDS = ["INITIAL", "RENEWAL"] as const;

/** Why the Board's close closed a row: a household application's is the Board's, a check review's is the review's; an agreement row records none. */
function boardCloseReason(kind: OrgMembershipProcessKind): CloseReason | null {
    if (kind === "PERSON_BG") return "REVIEW_CLOSED";
    return (HOUSEHOLD_KINDS as readonly string[]).includes(kind) ? "BOARD" : null;
}

/** What a close's audit row carries when the household was denied at the close: a denial's close, a refund's, or a restore's. */
const DENIAL_CLOSE_MARKS: readonly (readonly ["reason" | "closeReason", string])[] = [
    ["reason", DENY_CLOSE_REASON],
    ["closeReason", DENY_CLOSE_REASON],
    ["reason", "household restored"],
];

/**
 * Locks a household's membership, household and applications FOR UPDATE, in the
 * order lib/lockOrder.ts states, and returns the open applications, for a deny, a
 * restore or an archive to act on.
 */
export async function lockOpenApplications(tx: TxClient, orgMembershipId: number) {
    const [membership] = await tx.$queryRaw<{ householdId: number }[]>`SELECT "householdId" FROM "OrgMembership" WHERE id = ${orgMembershipId} FOR UPDATE`;
    if (membership) await lockHouseholdRows(tx, [membership.householdId]);
    await tx.$queryRaw`SELECT id FROM "OrgMembershipProcess" WHERE "orgMembershipId" = ${orgMembershipId} ORDER BY id FOR UPDATE`;
    return tx.orgMembershipProcess.findMany({
        where: { orgMembershipId, kind: { in: [...HOUSEHOLD_KINDS] }, ...openProcess.where },
        select: { id: true, status: true, paidAt: true },
    });
}

/** How many applications {@link lockOpenApplications} would return now, read without locking. */
export function countOpenApplications(tx: TxClient, orgMembershipId: number) {
    return tx.orgMembershipProcess.count({ where: { orgMembershipId, kind: { in: [...HOUSEHOLD_KINDS] }, ...openProcess.where } });
}

/** A denial's paid open applications owe their refund: the application and its paying row record when. */
async function markRefundsOwed(tx: TxClient, processIds: number[]) {
    const now = new Date();
    for (const processId of processIds) {
        const { count } = await tx.orgMembershipProcess.updateMany({ where: { id: processId, paidAt: { not: null }, refundOwedAt: null }, data: { refundOwedAt: now } });
        if (count === 0) continue;
        await lockPaymentRows(tx, processId);
        await markPayingRowRefundOwed(tx, processId, now);
    }
}

/** The reason on the audit row of each application a household close closes. */
const HOUSEHOLD_CLOSE_REASON = {
    deny: DENY_CLOSE_REASON,
    archive: "household archived",
    nextYearOpened: "next year's renewals opened",
} as const;

/**
 * Closes open applications of a household: every one when the board denies or archives
 * it, so nothing decided before carries across, or an earlier year's renewals when the
 * next year's renewals open. Only an unpaid application closes. A deny never refuses:
 * it leaves a paid one open, to carry the refund owed; that one closes once its refund
 * is recorded. An archive refuses, rolling back the caller's transaction, while one
 * still has a payment recorded or sits at a step `HOUSEHOLD_CLOSABLE_STATUSES` leaves out.
 */
export async function closeHouseholdApplications(
    tx: TxClient,
    open: Awaited<ReturnType<typeof lockOpenApplications>>,
    actor: AuditActor,
    action: keyof typeof HOUSEHOLD_CLOSE_REASON,
) {
    if (action === "archive" && open.some((p) => p.paidAt)) {
        throw new ReviewError("wrong_phase", "This household has an application with a payment recorded. Refund it in Shopify and record the refund first, then archive the household.");
    }
    const closing = open.filter((p) => !p.paidAt);
    if (action === "deny") await markRefundsOwed(tx, open.filter((p) => p.paidAt).map((p) => p.id));
    if (action === "archive" && closing.some((p) => !(HOUSEHOLD_CLOSABLE_STATUSES as readonly string[]).includes(p.status))) {
        throw new ReviewError("wrong_phase", "This household has an application at a step an archive cannot close. Resolve that application first, then archive the household.");
    }
    for (const p of closing) {
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: p.id, ...fromWhere(p.status), paidAt: null },
            data: {
                status: "ARCHIVED",
                archivedFromStatus: p.status,
                stageEnteredAt: now,
                isPaymentPlanRequested: false,
                archivedAt: now,
                archivedReason: action === "deny" ? "DENIAL" : "BOARD",
            },
        });
        if (count !== 1) throw new ReviewError("wrong_phase", "An application in this household changed while you were acting on it. Reload and try again.");
        await closePlanRequest(tx, p.id, "WITHDRAWN", { decidedBy: actor, decidedAt: now, reason: null });
        await copySigningToRequests(tx, [p.id]);
        await tx.auditLog.create({
            data: {
                ...actor,
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: p.id,
                oldData: { status: p.status },
                newData: { status: "ARCHIVED", reason: HOUSEHOLD_CLOSE_REASON[action] },
            },
        });
    }
}

/**
 * Why reopening would break a household rule, or null. A DENIED household starts
 * nothing; a household has one open application at a time (BLOCKED counts as open:
 * the board must resolve it first); an ACTIVE household gets renewals, never a
 * second joining application; a household application is reopened only within its
 * own membership year. Person-scoped kinds allow one open item per subject.
 */
async function reopenRefusal(tx: TxClient, process: OrgMembershipProcess, householdId: number | null, boundary: Date | null | undefined, today: Date): Promise<string | null> {
    const yearRefusal = process.kind === "PERSON_AGREEMENT"
        ? agreementYearRefusal(process.membershipYear, boundary, today)
        : reopenYearRefusal(process.kind, process.membershipYear, boundary, today);
    if (yearRefusal) return yearRefusal;

    const membership = householdId == null ? null : await tx.orgMembership.findUnique({ where: { householdId }, select: { status: true } });
    if (membership?.status === "DENIED") return "This household has been denied membership. Restore the household before reopening its application.";
    if (process.kind === "INITIAL" && membership?.status === "ACTIVE") return "This household is already an active Treehouse Member, so its joining application cannot be reopened.";

    const sibling = await tx.orgMembershipProcess.findFirst({
        where: {
            id: { not: process.id },
            ...openProcess.where,
            ...((HOUSEHOLD_KINDS as readonly string[]).includes(process.kind)
                ? { orgMembershipId: process.orgMembershipId, kind: { in: [...HOUSEHOLD_KINDS] } }
                : process.subjectPersonId === null && process.requestedForHouseholdId !== null
                    ? { subjectPersonId: null, requestedForHouseholdId: process.requestedForHouseholdId, kind: process.kind }
                    : { subjectPersonId: process.subjectPersonId, kind: process.kind }),
        },
        select: { id: true },
    });
    if (sibling) return `Another application (#${sibling.id}) is already open for this household. Resolve or close it first.`;
    return null;
}

/** Why an agreement for `year` can't be reopened, or null: its year has ended. */
function agreementYearRefusal(year: number | null, boundary: Date | null | undefined, today: Date): string | null {
    if (year == null || !boundary || !membershipYearEnded(year, boundary, today)) return null;
    return `This agreement is for ${membershipYearLabel(year)}, which has ended, so it can't be reopened.`;
}

/**
 * Whether the household was denied when this application closed or at any point
 * since. Zoho gives no signing time, so a signature found at Reopen may have been
 * made during that denial.
 */
async function deniedSinceClose(tx: TxClient, processId: number, householdId: number): Promise<boolean> {
    const close = await tx.auditLog.findFirst({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: processId, newData: { path: ["status"], equals: "ARCHIVED" } },
        orderBy: { id: "desc" },
        select: { id: true },
    });
    if (!close) return false;
    const evidence = await tx.auditLog.findFirst({
        where: {
            OR: [
                { id: close.id, OR: DENIAL_CLOSE_MARKS.map(([path, equals]) => ({ newData: { path: [path], equals } })) },
                {
                    tableName: "OrgMembership",
                    secondaryAffectedEntity: householdId,
                    id: { gt: close.id },
                    OR: [{ newData: { path: ["status"], equals: "DENIED" } }, { oldData: { path: ["status"], equals: "DENIED" } }],
                },
            ],
        },
        select: { id: true },
    });
    return evidence !== null;
}

const FORGET_SIGNING_REQUEST = { zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null };

/**
 * Board "Reopen": returns a closed application to the step it was closed from
 * (`archivedFromStatus`, captured by the close write). Refuses with the reason when
 * the household is DENIED, already has another open application, the next
 * year's renewal window has opened since the application's own year, or an
 * agreement's year has ended, then picks up a
 * signature made while closed and re-runs the external advance so a gate met while
 * closed doesn't strand the application. When the household was denied since the
 * close, the unsigned signing request is forgotten in the reopen write instead, and
 * the family signs again. A household row closed with a payment and no year reopens
 * with the year its payment falls in. The households it touches are then settled on their
 * people's check standing, which may block it or open its check review.
 */
export async function unarchiveApplication(processId: number, actorId: number) {
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
    if (!process) throw new ReviewError("not_found", "Application not found.");
    if (process.status !== "ARCHIVED") throw new ReviewError("wrong_phase", "Only a closed application can be reopened.");
    const households = await reviewHouseholds(prisma, process);
    await assertNoConflict(prisma, process, households, actorId, "reopen");

    const target = process.archivedFromStatus ?? undefined;
    if (!target || !RESTORABLE_STATUSES.has(target)) {
        throw new ReviewError("wrong_phase", "Cannot determine the step this application was closed from.");
    }
    const householdId = await applicantHousehold(prisma, process);
    const today = await orgToday();

    let reopened: { forgotRequest: boolean } | null;
    try {
        reopened = await prisma.$transaction(async (tx) => {
            // Same lock startIntake/createRenewalProcess take, so a new application
            // can't open between the sibling check and the reopen.
            if (householdId != null) await tx.$queryRaw`SELECT id FROM "OrgMembership" WHERE "householdId" = ${householdId} FOR UPDATE`;
            await lockAndAssertNoConflict(tx, process, households, actorId, "reopen");
            if (process.kind === "PERSON_BG" && await wrongPersonClosedAt(tx, processId)) {
                throw new ReviewError("wrong_phase", "The Board closed this check review as opened for the wrong person. Reopen it with a reason instead.");
            }
            const settings = await tx.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
            const refusal = await reopenRefusal(tx, process, householdId, settings?.orgMembershipYearBoundary, today);
            if (refusal) throw new ReviewError("wrong_phase", refusal);
            const forgotRequest = householdId != null && process.zohoEnvelopeId != null && process.contractSignedAt == null
                && await deniedSinceClose(tx, processId, householdId);
            const { count } = await tx.orgMembershipProcess.updateMany({
                where: { id: processId, ...fromWhere("ARCHIVED") },
                data: { status: target, archivedFromStatus: null, stageEnteredAt: new Date(), archivedAt: null, archivedReason: null, ...(forgotRequest ? FORGET_SIGNING_REQUEST : {}) },
            });
            if (count !== 1) return null; // a concurrent reopen won; it wrote the audit row
            await copySigningToRequests(tx, [processId]);
            await refreshCheckGates(tx, [householdId]);
            await tx.auditLog.create({
                data: {
                    ...personActor(actorId),
                    action: "EDIT",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: processId,
                    oldData: { status: "ARCHIVED", ...(forgotRequest ? { zohoEnvelopeId: process.zohoEnvelopeId, zohoActionId: process.zohoActionId, zohoSignerPersonId: process.zohoSignerPersonId } : {}) },
                    newData: { status: target, unarchived: true, ...(forgotRequest ? { ...FORGET_SIGNING_REQUEST, reason: "household denied since close" } : {}) },
                },
            });
            return { forgotRequest };
        });
    } catch (e) {
        // The partial unique indexes (membership_one_inflight_*) back the sibling check.
        if (isPrismaError(e, "P2002")) {
            throw new ReviewError("wrong_phase", "Another application is already open for this household. Resolve or close it first.");
        }
        throw e;
    }
    if (reopened && !reopened.forgotRequest) await pickUpMissedSignature(process);
    const { settleAfterEvent } = await settleModule();
    for (const id of await reviewHouseholds(prisma, process)) {
        await settleAfterEvent(id, "reopen", {}, { processId });
    }
    const advanced = await advanceExternalIfComplete(processId);
    return { status: advanced?.status ?? target };
}
