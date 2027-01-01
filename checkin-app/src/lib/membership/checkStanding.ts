import type { DbClient } from "@/lib/db-client";
import prisma from "@/lib/prisma";
import { householdLeadsWhere } from "@/lib/household/leads";
import { householdYear, personBgOpen } from "@/lib/membership/lifecycle";
import { bgThresholdForYear } from "@/lib/membership/renewal";
import { jsonField } from "@/lib/membership/rules/jsonField";
import { liveMembershipYear } from "@/lib/programYear";

export { jsonField };

/** Whether a check date falls inside the window, whatever the person's reviews say. */
export function checkDateValid(lastBackgroundCheck: Date | null, threshold: Date | null): boolean {
    return !!threshold && !!lastBackgroundCheck && lastBackgroundCheck.getTime() >= threshold.getTime();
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
