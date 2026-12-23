import type { DbClient } from "@/lib/db-client";
import { isAdultAsOf } from "@/lib/household/secondLead";
import type { AgeFacts } from "@/lib/programAge";
import { fromWhere } from "@/lib/membership/lifecycle";
import { AGREEMENT_OWED_WHERE, householdsLatestPaidYears, membershipYearAt } from "@/lib/membership/personAgreementTriggers";
import { LIVE_VISIT } from "@/lib/visit/filters";
import type { CompliancePersonRow } from "./people";
import type { CompliancePolicy } from "./policy";

/** Individual agreements opened and not yet signed: the board's chase list. Independent of the check policy. */
export async function peopleAwaitingAgreement(db: DbClient): Promise<(CompliancePersonRow & { agreementYear: number | null })[]> {
    const openAgreements = await db.orgMembershipProcess.findMany({
        where: { kind: "PERSON_AGREEMENT", status: "PENDING_EXTERNAL_ACTION" },
        select: { membershipYear: true, subjectPerson: { select: { id: true, name: true, householdId: true } } },
    });
    return openAgreements.flatMap(({ membershipYear, subjectPerson }) =>
        subjectPerson
            ? [{
                  personId: subjectPerson.id,
                  name: subjectPerson.name || `Person #${subjectPerson.id}`,
                  householdId: subjectPerson.householdId,
                  programId: null,
                  programName: null,
                  reason: "AGREEMENT_OUTSTANDING",
                  agreementYear: membershipYear,
              }]
            : [],
    );
}

export type FreeTimeVisit = {
    arrivedAt: Date;
    person: { id: number } & AgeFacts;
};

/** The newest visit of each adult on `today`, in the order each adult first appears. */
export function latestAdultFreeVisits<V extends FreeTimeVisit>(visits: V[], today: Date): V[] {
    const latest = new Map<number, V>();
    for (const v of visits) {
        if (!isAdultAsOf(v.person, today)) continue;
        const kept = latest.get(v.person.id);
        if (!kept || v.arrivedAt > kept.arrivedAt) latest.set(v.person.id, v);
    }
    return [...latest.values()];
}

/**
 * Adults who aren't a household lead, in a member household, who checked in outside any
 * program this membership year with no agreement signed for the household's latest paid
 * year and none open (an open one is on the awaiting list). Empty with no boundary set,
 * as the yearly agreement pass is.
 */
export async function peopleFreeTimeWithoutAgreement(
    db: DbClient,
    policy: CompliancePolicy,
): Promise<(CompliancePersonRow & { lastVisitAt: string })[]> {
    const agreementSince = policy.boundary ? membershipYearAt(policy.boundary, policy.today).start : null;
    const freeTimeVisits = agreementSince ? await db.visit.findMany({
        where: {
            ...LIVE_VISIT,
            associatedEventId: null,
            arrivedAt: { gte: agreementSince },
            person: {
                ...AGREEMENT_OWED_WHERE,
                household: { ...AGREEMENT_OWED_WHERE.household, archivedAt: null },
                OR: [{ isDeclaredAdult: true }, { ageToCome: "ADULT" }, { dateOfBirth: { not: null } }],
                personBgProcesses: { none: { kind: "PERSON_AGREEMENT", ...fromWhere("PENDING_EXTERNAL_ACTION") } },
            },
        },
        select: { arrivedAt: true, person: { select: { id: true, name: true, householdId: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true } } },
        orderBy: { arrivedAt: "desc" },
    }) : [];
    const paidYears = await householdsLatestPaidYears([...new Set(freeTimeVisits.map((v) => v.person.householdId))], db);
    const signedAgreements = freeTimeVisits.length ? await db.orgMembershipProcess.findMany({
        where: { kind: "PERSON_AGREEMENT", contractSignedAt: { not: null }, subjectPersonId: { in: [...new Set(freeTimeVisits.map((v) => v.person.id))] } },
        select: { subjectPersonId: true, membershipYear: true },
    }) : [];
    const signedFor = (personId: number, householdId: number) =>
        signedAgreements.some((a) => a.subjectPersonId === personId && a.membershipYear === paidYears.get(householdId));
    const unsigned = freeTimeVisits.filter((v) => !signedFor(v.person.id, v.person.householdId));
    return latestAdultFreeVisits(unsigned, policy.today).map((v) => ({
        personId: v.person.id,
        name: v.person.name || `Person #${v.person.id}`,
        householdId: v.person.householdId,
        programId: null,
        programName: null,
        reason: "FREE_TIME_WITHOUT_AGREEMENT",
        lastVisitAt: v.arrivedAt.toISOString(),
    }));
}
