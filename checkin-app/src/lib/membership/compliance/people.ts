import type { DbClient } from "@/lib/db-client";
import { disputingReviews, loadCheckReviews } from "@/lib/membership/checkRejections";
import { personBgOpen } from "@/lib/membership/lifecycle";
import { bgFreshThreshold, personBgVerdict } from "@/lib/membership/personBgCheck";
import { hasKnownAge } from "@/lib/programAge";
import { bgObligatedWhere, ENROLLED_PARTICIPANT, recentProgramWhere } from "@/lib/person/filters";
import { membershipYearStart } from "@/lib/programYear";
import type { CompliancePolicy } from "./policy";

/** A person-scoped row: program people may sit outside a member household. */
export type CompliancePersonRow = {
    personId: number;
    name: string;
    householdId: number;
    programId: number | null;
    programName: string | null;
    reason: string;
};

export type StaffRole = "LEADER" | "CORE_VOLUNTEER" | "VOLUNTEER" | "ADMINISTRATOR";
export type StaffedProgram = { programId: number; programName: string; role: StaffRole };

/** A person-scoped row of a check list, with every program the person staffs. */
export type ComplianceObligatedRow = CompliancePersonRow & { programs: StaffedProgram[] };

type ProgramRef = { id: number; name: string; appliesToYear: number };

/** A check-obligated person's program places and live positions. */
export type ObligatedPerson = {
    programParticipants: { program: ProgramRef }[];
    programVolunteers: { isCore: boolean; program: ProgramRef }[];
    programsLed: ProgramRef[];
    instancesLed: { program: ProgramRef }[];
    programsAdministered: { program: ProgramRef }[];
    _count: { budgetOwnersOwned: number; budgetOwnerTreasurerships: number; toolStatuses: number; roles: number };
};

/** The latest year the person serves: a program's year for a program place, the live year for a bucket place, tool certifier or role. */
export function servedYear(p: ObligatedPerson, liveYear: number): number {
    const programYears = [
        ...[...p.programParticipants, ...p.programVolunteers, ...p.instancesLed, ...p.programsAdministered].map((a) => a.program.appliesToYear),
        ...p.programsLed.map((l) => l.appliesToYear),
    ];
    const holdsLivePosition = p._count.budgetOwnersOwned + p._count.budgetOwnerTreasurerships + p._count.toolStatuses + p._count.roles > 0;
    return Math.max(...programYears, ...(holdsLivePosition || !programYears.length ? [liveYear] : []));
}

/** One program for context: the first attachment found across the five roles. */
export function contextProgram(p: ObligatedPerson): { id: number; name: string } | null {
    return (
        p.programParticipants[0]?.program ??
        p.programVolunteers[0]?.program ??
        p.programsLed[0] ??
        p.instancesLed[0]?.program ??
        p.programsAdministered[0]?.program ??
        null
    );
}

const staffed = (program: { id: number; name: string }, role: StaffRole): StaffedProgram =>
    ({ programId: program.id, programName: program.name, role });

/** Every program the person leads, administers or volunteers on, with their role on it. */
export function staffedPrograms(p: ObligatedPerson): StaffedProgram[] {
    return [
        ...p.programsLed.map((l) => staffed(l, "LEADER")),
        ...p.programsAdministered.map((a) => staffed(a.program, "ADMINISTRATOR")),
        ...p.programVolunteers.map((v) => staffed(v.program, v.isCore ? "CORE_VOLUNTEER" : "VOLUNTEER")),
    ];
}

/**
 * Check-obligated people (bgObligatedWhere: program-attached, administering a program, or holding a position)
 * whose check is not valid at the start of the year they serve, with age judged at
 * that same day. Anyone with no age on file goes to `missingDob`; an adult whose exact age is
 * to come owes the check too, so they are on both lists. Empty when the policy is unset.
 */
export async function peopleOwingCheck(
    db: DbClient,
    policy: CompliancePolicy,
): Promise<{ needingCheck: ComplianceObligatedRow[]; missingDob: ComplianceObligatedRow[] }> {
    const needingCheck: ComplianceObligatedRow[] = [];
    const missingDob: ComplianceObligatedRow[] = [];
    if (!policy.checkPolicySet) return { needingCheck, missingDob };
    const recent = recentProgramWhere(policy.today);
    const programSelect = { select: { id: true, name: true, appliesToYear: true } };
    const people = await db.person.findMany({
        where: bgObligatedWhere(policy.today),
        select: {
            id: true,
            name: true,
            householdId: true,
            dateOfBirth: true,
            isDeclaredAdult: true,
            ageToCome: true,
            lastBackgroundCheck: true,
            programParticipants: { where: { ...ENROLLED_PARTICIPANT, program: recent }, select: { program: programSelect } },
            programVolunteers: { where: { program: recent }, select: { isCore: true, program: programSelect } },
            programsLed: { where: recent, ...programSelect },
            instancesLed: { where: { program: recent }, select: { program: programSelect } },
            programsAdministered: { where: { program: recent }, select: { program: programSelect } },
            _count: {
                select: {
                    budgetOwnersOwned: { where: { archivedAt: null } },
                    budgetOwnerTreasurerships: { where: { budgetOwner: { archivedAt: null } } },
                    toolStatuses: { where: { level: "MAY_CERTIFY_OTHERS" } },
                    roles: true,
                },
            },
        },
        orderBy: { name: "asc" },
    });
    for (const p of people) {
        const yearStart = membershipYearStart(policy.boundary, servedYear(p, policy.liveYear));
        const verdict = personBgVerdict(p, yearStart, bgFreshThreshold(yearStart, policy.bgRecheckMonths));
        const owesAge = !hasKnownAge(p);
        if (!owesAge && verdict !== "NEEDED") continue;
        const prog = contextProgram(p);
        const row = (reason: string): ComplianceObligatedRow => ({
            personId: p.id,
            name: p.name || `Person #${p.id}`,
            householdId: p.householdId,
            programId: prog?.id ?? null,
            programName: prog?.name ?? null,
            reason,
            programs: staffedPrograms(p),
        });
        if (owesAge) missingDob.push(row("DOB_MISSING"));
        if (verdict === "NEEDED") needingCheck.push(row("PERSON_BG_NEEDED"));
    }
    return { needingCheck, missingDob };
}

/** People whose own open or blocked check review is disputed. Listed whatever the policy. */
export async function peopleWithDisputedCheck(db: DbClient): Promise<CompliancePersonRow[]> {
    const reviewed = await db.orgMembershipProcess.findMany({
        where: { kind: "PERSON_BG", subjectPersonId: { not: null }, ...personBgOpen.where },
        select: { subjectPersonId: true },
    });
    const reviewedIds = [...new Set(reviewed.flatMap((r) => (r.subjectPersonId === null ? [] : [r.subjectPersonId])))];
    const reviewsByPerson = await loadCheckReviews(db, reviewedIds);
    const disputedIds = reviewedIds.filter((id) => disputingReviews(reviewsByPerson.get(id) ?? []).length > 0);
    const disputedPeople = disputedIds.length
        ? await db.person.findMany({ where: { id: { in: disputedIds } }, select: { id: true, name: true, householdId: true }, orderBy: { name: "asc" } })
        : [];
    return disputedPeople.map((p) => ({
        personId: p.id,
        name: p.name || `Person #${p.id}`,
        householdId: p.householdId,
        programId: null,
        programName: null,
        reason: "BG_DISPUTED",
    }));
}
