import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { leadMembersWhere } from "@/lib/household/leads";
import { checkValidFor } from "@/lib/membership/checkStanding";
import { isKnownMinor } from "@/lib/membership/rules/checkStarted";
import { failingCheckHouseholds } from "@/lib/membership/compliance/households";
import { peopleOwingCheck } from "@/lib/membership/compliance/people";
import { loadCompliancePolicy, type CompliancePolicy } from "@/lib/membership/compliance/policy";
import { fromWhere, householdYear, IN_FLIGHT_RENEWAL, personBgOpen } from "@/lib/membership/lifecycle";
import { isKnownAdult } from "@/lib/programAge";

/** The steps of an application the family has submitted and nothing has blocked. */
const SUBMITTED = IN_FLIGHT_RENEWAL.filter((s) => s !== "PENDING_RENEWAL");

/**
 * Adults of each household whose submitted application still waits on its check, with
 * no clearance valid for the application's year: its leads, and other members known
 * to be adults, so a child with no age on file is never offered. Leaves out blocked and
 * refund-owed applications, which wait on the Board.
 */
async function applicationAdults(today: Date): Promise<number[]> {
    const apps = await prisma.orgMembershipProcess.findMany({
        where: {
            kind: { in: ["INITIAL", "RENEWAL"] },
            status: { in: SUBMITTED },
            refundOwedAt: null,
            checkGate: { in: ["NOT_STARTED", "UNDERWAY"] },
        },
        select: {
            id: true, kind: true, appliesToYear: true, membershipYear: true,
            orgMembership: { select: { household: { select: { householdMembers: {
                select: { id: true, isHouseholdLead: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, lastBackgroundCheck: true },
            } } } } },
        },
    });
    const yearOf = (app: (typeof apps)[number]) => app.appliesToYear ?? householdYear(app);
    const years = [...new Set(apps.map(yearOf))];
    const thresholds = new Map(await Promise.all(years.map(async (year) => [year, await checkValidFor(year)] as const)));
    return apps.flatMap((app) => {
        const threshold = thresholds.get(yearOf(app));
        return (app.orgMembership?.household.householdMembers ?? [])
            .filter((p) => p.isHouseholdLead || isKnownAdult(p, today))
            .filter((p) => !(threshold && p.lastBackgroundCheck && p.lastBackgroundCheck >= threshold))
            .map((p) => p.id);
    });
}

/** The leads of each ACTIVE household the Compliance page lists because no lead has a valid check. */
async function staleHouseholdLeads(policy: CompliancePolicy): Promise<number[]> {
    const failing = await failingCheckHouseholds(prisma, policy);
    const stale = [...failing].filter(([, reasons]) => reasons.includes("STALE_BG")).map(([householdId]) => householdId);
    const leads = await prisma.person.findMany({ where: { householdId: { in: stale }, ...leadMembersWhere() }, select: { id: true } });
    return leads.map((l) => l.id);
}

/** The person each open check review names whose check is not marked started. */
async function unstartedReviewSubjects(): Promise<number[]> {
    const reviews = await prisma.orgMembershipProcess.findMany({
        where: { kind: "PERSON_BG", ...fromWhere("PENDING_BG_REVIEW"), bgConsentAt: null, subjectPersonId: { not: null } },
        select: { subjectPersonId: true },
    });
    return reviews.flatMap((r) => r.subjectPersonId ?? []);
}

/**
 * Everyone who needs a background check that nobody has marked started: the adults of
 * households applying, the people Compliance lists as needing a check, the leads of
 * households it lists with no valid check, and anyone an open unstarted review names.
 * Leaves out known minors and denied households, whom `markCheckStarted` refuses,
 * archived households, and anyone a started or blocked review already covers.
 */
export async function peopleWithUnmarkedCheck(): Promise<number[]> {
    const today = await orgToday();
    const policy = await loadCompliancePolicy(prisma, today);
    const [applying, owing, stale, unstarted] = await Promise.all([
        applicationAdults(today),
        peopleOwingCheck(prisma, policy),
        staleHouseholdLeads(policy),
        unstartedReviewSubjects(),
    ]);
    const ids = [...new Set([...applying, ...owing.needingCheck.map((p) => p.personId), ...stale, ...unstarted])];
    if (!ids.length) return [];

    const people = await prisma.person.findMany({
        where: { id: { in: ids }, household: { archivedAt: null }, NOT: { household: { orgMembership: { status: "DENIED" } } } },
        select: { id: true, householdId: true, isHouseholdLead: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true },
    });
    const reviews = await prisma.orgMembershipProcess.findMany({
        where: {
            kind: "PERSON_BG",
            ...personBgOpen.where,
            OR: [{ subjectPersonId: { in: ids } }, { subjectPersonId: null, requestedForHouseholdId: { in: people.map((p) => p.householdId) } }],
        },
        select: { status: true, bgConsentAt: true, subjectPersonId: true, requestedForHouseholdId: true },
    });
    const covered = new Set(reviews.filter((r) => r.bgConsentAt || r.status === "BLOCKED").map((r) => r.subjectPersonId));
    // A review naming nobody yet stands for the leads of the household it was requested for.
    const awaitingNaming = new Set(reviews.filter((r) => r.subjectPersonId === null).map((r) => r.requestedForHouseholdId));
    return people
        .filter((p) => !isKnownMinor(p, today) && !covered.has(p.id) && !(p.isHouseholdLead && awaitingNaming.has(p.householdId)))
        .map((p) => p.id);
}
