import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import prisma from "@/lib/prisma";
import { householdLeadsWhere } from "@/lib/household/leads";
import { householdYear, personBgOpen, type ProcessStatus } from "@/lib/membership/lifecycle";
import { bgThresholdForYear } from "@/lib/membership/renewal";
import { jsonField } from "@/lib/membership/rules/jsonField";
import { liveMembershipYear } from "@/lib/programYear";

export { jsonField };

/**
 * A person's background-check standing, derived from their own check reviews
 * (PERSON_BG rows naming them) and their `lastBackgroundCheck`.
 *
 * - DISPUTED: a review is BLOCKED, or its rejection was Board-reset or changed to
 *   approve and it has not cleared since. It beats CLEARED: an old clearance never
 *   outweighs a new rejection.
 * - CLEARED: `lastBackgroundCheck` inside the window, nothing disputed.
 * - PENDING: a review naming them is open with the check started, nothing disputed.
 * - NONE: none of the above.
 */
export type CheckStanding = "CLEARED" | "DISPUTED" | "PENDING" | "NONE";

/** One of the person's own check reviews, reduced to what standing reads. */
export type CheckReviewFacts = {
    id: number;
    status: ProcessStatus;
    bgConsentAt: boolean;
    /** Its rejection was Board-reset or changed to approve since its person was named. */
    sentBack: boolean;
};

type AuditFacts = { oldData: Prisma.JsonValue | null; newData: Prisma.JsonValue | null };

/**
 * A review's rejection history read from its audit rows, oldest first. Only a
 * rejection sent back counts: a Board reset of a BLOCKED review, or the rejector's
 * change to approve, which no later undo or reset takes back. A row that clears the
 * review's person (`newData.subjectPersonId: null`) begins a fresh history for whoever
 * is named next, but each person cleared off it keeps their earlier rejection: naming
 * them again, however many resets later, brings it back.
 *
 * - `sentBack`: the review is sent back for its current person.
 * - `heldRejection`: a person cleared off the review left a rejection on it that
 *   naming them again would bring back.
 */
export function rejectionHistory(rows: readonly AuditFacts[]): { sentBack: boolean; heldRejection: boolean } {
    let sentBack = false;
    let current: Prisma.JsonValue | undefined;
    const cleared = new Map<Prisma.JsonValue | undefined, boolean>();
    for (const { oldData, newData } of rows) {
        const action = jsonField(newData, "action");
        const sendsBack = action === "rejector changed to approve" || (action === "board reset" && jsonField(oldData, "status") === "BLOCKED");
        const subject = jsonField(newData, "subjectPersonId");
        if (subject === null) {
            const person = jsonField(oldData, "subjectPersonId");
            cleared.set(person, (cleared.get(person) ?? false) || sentBack || sendsBack);
            sentBack = false;
            current = undefined;
        } else if (action === "subject named") {
            sentBack = cleared.get(subject) ?? false;
            current = subject;
        } else if (sendsBack) sentBack = true;
    }
    const heldRejection = [...cleared].some(([person, held]) => held && person !== current);
    return { sentBack, heldRejection };
}

/** Whether a review's audit rows send it back for its current person (see rejectionHistory). */
export function sentBackForSubject(rows: readonly AuditFacts[]): boolean {
    return rejectionHistory(rows).sentBack;
}

/**
 * The reviews that make their person DISPUTED. A sent-back review stays disputing
 * through an undo of the changed approval; only a clearance (ACTIVE) ends it.
 */
export function disputingReviews(reviews: readonly CheckReviewFacts[]): CheckReviewFacts[] {
    return reviews.filter((r) => r.status === "BLOCKED" || (r.status === "PENDING_BG_REVIEW" && r.sentBack));
}

/** Whether a check date falls inside the window, whatever the person's reviews say. */
function checkDateValid(lastBackgroundCheck: Date | null, threshold: Date | null): boolean {
    return !!threshold && !!lastBackgroundCheck && lastBackgroundCheck.getTime() >= threshold.getTime();
}

export function checkStanding(lastBackgroundCheck: Date | null, reviews: readonly CheckReviewFacts[], threshold: Date | null): CheckStanding {
    if (disputingReviews(reviews).length) return "DISPUTED";
    if (checkDateValid(lastBackgroundCheck, threshold)) return "CLEARED";
    if (reviews.some((r) => r.status === "PENDING_BG_REVIEW" && r.bgConsentAt)) return "PENDING";
    return "NONE";
}

/**
 * The household qualifies on its background check: at least one lead's check date is
 * inside the window, and no review requested for it is waiting for its first reviewer
 * to name a person. A rejection changes the answer only once two reviewers have made
 * it, because that ends the person's check date.
 */
export function householdQualifies({ members, awaitingNaming }: { members: readonly { isHouseholdLead: boolean; dateValid: boolean }[]; awaitingNaming: boolean }): boolean {
    return !awaitingNaming && members.some((m) => m.isHouseholdLead && m.dateValid);
}

const bgPolicy = (db: DbClient) => db.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true, bgRecheckMonths: true } });

/**
 * The earliest check date valid at the start of membership year `year`, from live
 * board settings; null when the policy, the boundary or the year is unset. Every
 * gate on "is this check current" measures with this yardstick.
 */
export async function checkValidFor(year: number | null, db: DbClient = prisma): Promise<Date | null> {
    const settings = await bgPolicy(db);
    return bgThresholdForYear(settings?.orgMembershipYearBoundary ?? null, settings?.bgRecheckMonths, year);
}

/**
 * checkValidFor the year a household application is for: the year it paid for, else
 * the year it was opened for.
 */
export async function checkValidForApplication(
    app: { id: number; kind: string; appliesToYear: number | null; membershipYear: number | null },
    db: DbClient = prisma,
): Promise<Date | null> {
    const settings = await bgPolicy(db);
    return bgThresholdForYear(settings?.orgMembershipYearBoundary ?? null, settings?.bgRecheckMonths, app.appliesToYear ?? householdYear(app));
}

/** checkValidFor the live year on `today`, an org calendar day: for a household with no open application. */
export async function checkValidForLiveYear(today: Date, db: DbClient = prisma): Promise<Date | null> {
    const settings = await bgPolicy(db);
    const boundary = settings?.orgMembershipYearBoundary ?? null;
    return bgThresholdForYear(boundary, settings?.bgRecheckMonths, liveMembershipYear(boundary, today));
}

/** Each open or blocked check review naming one of `personIds`, keyed by subject. */
export async function loadCheckReviews(db: DbClient, personIds: readonly number[]): Promise<Map<number, CheckReviewFacts[]>> {
    const byPerson = new Map<number, CheckReviewFacts[]>(personIds.map((id) => [id, []]));
    if (!personIds.length) return byPerson;
    const rows = await db.orgMembershipProcess.findMany({
        where: { kind: "PERSON_BG", subjectPersonId: { in: [...personIds] }, ...personBgOpen.where },
        select: { id: true, status: true, bgConsentAt: true, subjectPersonId: true },
    });
    const audits = rows.length
        ? await db.auditLog.findMany({
              where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: rows.map((r) => r.id) } },
              orderBy: { id: "asc" },
              select: { affectedEntityId: true, oldData: true, newData: true },
          })
        : [];
    for (const r of rows) {
        const sentBack = sentBackForSubject(audits.filter((a) => a.affectedEntityId === r.id));
        byPerson.get(r.subjectPersonId!)?.push({ id: r.id, status: r.status, bgConsentAt: !!r.bgConsentAt, sentBack });
    }
    return byPerson;
}

export type HouseholdCheckStandings = {
    /** `dateValid`: their check date is inside the window, even when a dispute outweighs it. */
    members: { personId: number; isHouseholdLead: boolean; standing: CheckStanding; dateValid: boolean; disputing: CheckReviewFacts[] }[];
    awaitingNaming: boolean;
};

/**
 * Each household's members with their standing and the reviews disputing it, and
 * whether a review requested for it still names nobody. Each household is measured
 * against its own threshold; the reads do not grow with the number of households.
 */
export async function checkStandingsByHousehold(db: DbClient, thresholds: ReadonlyMap<number, Date | null>): Promise<Map<number, HouseholdCheckStandings>> {
    const standings = new Map<number, HouseholdCheckStandings>([...thresholds.keys()].map((id) => [id, { members: [], awaitingNaming: false }]));
    if (!standings.size) return standings;
    const householdIds = [...standings.keys()];
    const people = await db.person.findMany({ where: { householdId: { in: householdIds } }, select: { id: true, householdId: true, isHouseholdLead: true, lastBackgroundCheck: true } });
    const reviews = await loadCheckReviews(db, people.map((m) => m.id));
    for (const m of people) {
        const own = reviews.get(m.id) ?? [];
        const threshold = thresholds.get(m.householdId) ?? null;
        const standing = checkStanding(m.lastBackgroundCheck, own, threshold);
        standings.get(m.householdId)?.members.push({ personId: m.id, isHouseholdLead: m.isHouseholdLead, standing, dateValid: checkDateValid(m.lastBackgroundCheck, threshold), disputing: disputingReviews(own) });
    }
    const unnamed = await db.orgMembershipProcess.findMany({
        where: { kind: "PERSON_BG", requestedForHouseholdId: { in: householdIds }, subjectPersonId: null, ...personBgOpen.where },
        select: { requestedForHouseholdId: true },
    });
    for (const { requestedForHouseholdId } of unnamed) {
        const household = requestedForHouseholdId === null ? undefined : standings.get(requestedForHouseholdId);
        if (household) household.awaitingNaming = true;
    }
    return standings;
}

/** checkStandingsByHousehold for one household. */
export async function householdCheckStandings(db: DbClient, householdId: number, threshold: Date | null): Promise<HouseholdCheckStandings> {
    const standings = await checkStandingsByHousehold(db, new Map([[householdId, threshold]]));
    return standings.get(householdId)!;
}

/**
 * Whether no lead's check date is valid any more for an application stamped cleared:
 * a date two rejections ended, or a lead who has left. Never lapses while the check
 * policy is unset, which leaves nothing to measure against.
 */
export async function householdCheckLapsed(db: DbClient, householdId: number, app: Parameters<typeof checkValidForApplication>[0]): Promise<boolean> {
    const threshold = await checkValidForApplication(app, db);
    if (threshold === null) return false;
    const { members } = await householdCheckStandings(db, householdId, threshold);
    return !members.some((m) => m.isHouseholdLead && m.dateValid);
}

/** Whether anyone in the household holds a DISPUTED check standing; the window does not matter for a dispute. */
export async function householdHasDisputedCheck(db: DbClient, householdId: number): Promise<boolean> {
    const { members } = await householdCheckStandings(db, householdId, null);
    return members.some((m) => m.standing === "DISPUTED");
}

/**
 * Whether a check review still carries a rejection: sent back for its current person,
 * or left by a person a wrong-person reset cleared off it. Closing such a review would
 * erase that rejection.
 */
export async function reviewHoldsRejection(db: DbClient, processId: number): Promise<boolean> {
    const rows = await db.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: processId },
        orderBy: { id: "asc" },
        select: { oldData: true, newData: true },
    });
    const { sentBack, heldRejection } = rejectionHistory(rows);
    return sentBack || heldRejection;
}

/**
 * Whether the household's background check is under way for the advance to payment
 * and the resume after a block: a lead's own review has the check started, or a
 * review the household asked for still waits to be named. A started check for any
 * other adult does not count.
 */
export async function householdCheckStarted(db: DbClient, householdId: number): Promise<boolean> {
    const started = await db.orgMembershipProcess.count({
        where: {
            kind: "PERSON_BG",
            ...personBgOpen.where,
            OR: [
                { bgConsentAt: { not: null }, subjectPerson: householdLeadsWhere(householdId) },
                { requestedForHouseholdId: householdId, subjectPersonId: null },
            ],
        },
    });
    return started > 0;
}
