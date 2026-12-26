import type { DbClient } from "@/lib/db-client";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import { leadMembersWhere } from "@/lib/household/leads";
import { calendarDayIn, type Instant } from "@/lib/time";

export type StampedLead = { id: number; name: string | null; email: string | null; lastBackgroundCheck: Date | null };

export type ClearedProcess<L extends StampedLead = StampedLead> = {
    bgClearedAt: Date | null;
    attestations: { subjectPersonId: number | null }[];
    orgMembership: { household: { householdMembers: L[] } | null } | null;
};

/**
 * The household's leads whose check day is the clearance day in `timeZone`, the org's zone.
 * Some stored check dates are the clearance's UTC day instead, so that day is tried too.
 * One stamp gives every lead the same date, so the two days' leads are never combined:
 * the day more leads carry wins.
 */
export function stampedLeads<L extends StampedLead>(process: ClearedProcess<L>, timeZone: string): L[] {
    const clearedAt = process.bgClearedAt;
    if (!clearedAt) return [];
    const leads = process.orgMembership?.household?.householdMembers ?? [];
    const checkedOn = (zone: string) => {
        const day = calendarDayIn(clearedAt, zone).getTime();
        return leads.filter((l) => l.lastBackgroundCheck?.getTime() === day);
    };
    const onOrgDay = checkedOn(timeZone);
    const onUtcDay = checkedOn("UTC");
    return onOrgDay.length > onUtcDay.length ? onOrgDay : onUtcDay;
}

/**
 * More than one lead stamped and no subject-named attestation. A single-lead household,
 * the fresh-check shortcut (it stamps no Person) and a clearance under per-adult rules
 * all fall out here.
 */
export function isBlanketStamp(process: Pick<ClearedProcess, "attestations">, stamped: readonly unknown[]): boolean {
    return stamped.length > 1 && process.attestations.every((a) => a.subjectPersonId === null);
}

/**
 * Household clearances with no per-adult subject where more than one lead carries the
 * clearance day. `since` narrows to clearances at or after that moment.
 */
export async function blanketStampedChecks(db: DbClient, since: Instant | null) {
    const clearedProcesses = await db.orgMembershipProcess.findMany({
        where: {
            subjectPersonId: null,
            bgClearedAt: since ? { gte: since } : { not: null },
        },
        select: {
            id: true,
            bgClearedAt: true,
            attestations: { select: { subjectPersonId: true } },
            orgMembership: {
                select: {
                    household: {
                        select: {
                            id: true,
                            name: true,
                            householdMembers: {
                                where: leadMembersWhere(),
                                select: { id: true, name: true, email: true, lastBackgroundCheck: true },
                            },
                        },
                    },
                },
            },
        },
        orderBy: { bgClearedAt: "desc" },
    });

    const timeZone = await resolveDisplayTimezone(db);
    const suspect = clearedProcesses.flatMap((process) => {
        const household = process.orgMembership?.household;
        const stamped = stampedLeads(process, timeZone);
        return household && process.bgClearedAt && isBlanketStamp(process, stamped)
            ? [{ processId: process.id, bgClearedAt: process.bgClearedAt, household, stamped }]
            : [];
    });

    // The audit row with newData.bgConsentAt = true names whoever marked the household's
    // check started: a lead, or a board member. A lead is the best evidence of who went
    // to Averity, labelled for the board and never pre-selected or auto-cleared.
    const consentActorByProcess = new Map<number, number>();
    if (suspect.length) {
        const logs = await db.auditLog.findMany({
            where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: suspect.map((s) => s.processId) } },
            select: { affectedEntityId: true, actorId: true, newData: true },
        });
        for (const l of logs) {
            if ((l.newData as { bgConsentAt?: boolean } | null)?.bgConsentAt === true) {
                consentActorByProcess.set(l.affectedEntityId, l.actorId);
            }
        }
    }
    return suspect.map(({ processId, bgClearedAt, household, stamped }) => {
        const consentActorId = consentActorByProcess.get(processId) ?? null;
        return {
            processId,
            householdId: household.id,
            householdName: household.name || `Household #${household.id}`,
            bgClearedAt: bgClearedAt.toISOString(),
            // Only "was it one of these leads" helps: on the backstop path the actor is a board member.
            consentRecorded: consentActorId !== null,
            leads: stamped.map((l) => ({
                personId: l.id,
                name: l.name || l.email || `Person #${l.id}`,
                email: l.email,
                likelySubject: consentActorId === l.id,
            })),
        };
    });
}

export type ComplianceBlanketStampRow = Awaited<ReturnType<typeof blanketStampedChecks>>[number];

export type MergeSurvivor = { mergedArchive: { fromId: number; snapshot: unknown }[] };
export type MergeSource = { id: number; name: string | null; lastBackgroundCheck: Date | null };

/** The people merged into this survivor, read from their PersonMerge archive snapshots. */
export function mergeSourceIdentities(s: MergeSurvivor): MergeSource[] {
    return s.mergedArchive.map((a) => {
        const snap = (a.snapshot ?? {}) as { name?: string | null; lastBackgroundCheck?: string | null };
        return {
            id: a.fromId,
            name: snap.name ?? null,
            lastBackgroundCheck: snap.lastBackgroundCheck ? new Date(snap.lastBackgroundCheck) : null,
        };
    });
}

/** The earliest-merged record whose own check cleared; with none cleared, the earliest match. */
export function pickMergeSource(matches: MergeSource[], clearedIds: Set<number>): MergeSource | undefined {
    return matches.find((m) => clearedIds.has(m.id)) ?? matches[0];
}

/**
 * Survivors of a person merge whose check date is a merged-away record's. A merge keeps
 * the later date unconditionally, so this standing list is how the board spots a merge
 * of two different people.
 */
export async function mergeInheritedChecks(db: DbClient) {
    // A merge deletes the merged-away Person, so its PersonMerge snapshot holds the date and
    // name. The date sits in a Json blob, so the match runs below over the few survivors.
    const survivors = await db.person.findMany({
        where: {
            lastBackgroundCheck: { not: null },
            mergedArchive: { some: {} },
            household: { archivedAt: null },
        },
        select: {
            id: true,
            name: true,
            email: true,
            householdId: true,
            lastBackgroundCheck: true,
            mergedArchive: { select: { fromId: true, snapshot: true }, orderBy: [{ mergedAt: "asc" }, { id: "asc" }] },
        },
        orderBy: { name: "asc" },
    });
    const dateMatches = survivors.flatMap((survivor) => {
        const checkedAt = survivor.lastBackgroundCheck;
        if (!checkedAt) return [];
        const matches = mergeSourceIdentities(survivor).filter((m) => m.lastBackgroundCheck?.getTime() === checkedAt.getTime());
        return [{ survivor, checkedAt, matches }];
    });
    // A merge chain (A into B, then B into C) leaves several rows on C holding A's date.
    const chainIds = dateMatches.filter((r) => r.matches.length > 1).flatMap((r) => r.matches.map((m) => m.id));
    const clearedIds = new Set<number>();
    if (chainIds.length) {
        const clearances = await db.auditLog.findMany({
            where: {
                tableName: "OrgMembershipProcess",
                newData: { path: ["bgCleared"], equals: true },
                OR: chainIds.map((id) => ({ newData: { path: ["subjectPersonId"], equals: id } })),
            },
            select: { newData: true },
        });
        for (const c of clearances) clearedIds.add((c.newData as { subjectPersonId: number }).subjectPersonId);
    }
    return dateMatches.flatMap(({ survivor, checkedAt, matches }) => {
        const source = pickMergeSource(matches, clearedIds);
        return source
            ? [{
                  personId: survivor.id,
                  name: survivor.name || survivor.email || `Person #${survivor.id}`,
                  householdId: survivor.householdId,
                  lastBackgroundCheck: checkedAt.toISOString(),
                  fromName: source.name || `Person #${source.id}`,
              }]
            : [];
    });
}

export type ComplianceMergeInheritedRow = Awaited<ReturnType<typeof mergeInheritedChecks>>[number];
