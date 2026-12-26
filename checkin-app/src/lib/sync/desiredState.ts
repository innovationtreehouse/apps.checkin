import type { ListTargetKind } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import { canonicalizeEmail } from "@/lib/emailNormalize";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { settledThisCycleWhere } from "@/lib/membership/lifecycle";
import { coveredThrough, membershipYearCycle } from "@/lib/membership/renewal";
import { orgToday } from "@/lib/appSettings";
import { calculateAge } from "@/lib/time";
import { isKnownAdult } from "@/lib/programAge";

export type DesiredMember = { personId: number | null; email: string; reasons: string[] };
export type DesiredTarget = { targetKind: ListTargetKind; targetRef: string; members: DesiredMember[] };

const MIN_AGE = 13;

/** A list address's identity: trimmed and lower-cased; blank means no list. */
export function listRef(address: string | null | undefined): string | null {
    return address?.trim().toLowerCase() || null;
}

/**
 * Who should be on every app-managed Google list right now (design section 2.1).
 * Pure read: keeps no bookkeeping. A list exists only while its address is set.
 */
export async function computeDesiredState(db: DbClient, now: Date): Promise<DesiredTarget[]> {
    const people = await db.person.findMany({
        where: IN_LIVE_HOUSEHOLD,
        select: { id: true, email: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, isHouseholdLead: true, householdId: true },
    });
    const runDay = await orgToday(now, db);
    // Under 13 never; an unknown DOB counts only for a lead or a declared adult.
    const listable = (p: (typeof people)[number]) =>
        p.dateOfBirth ? calculateAge(p.dateOfBirth, runDay) >= MIN_AGE : p.isHouseholdLead || p.isDeclaredAdult;
    const byId = new Map(people.map((p) => [p.id, p]));
    const leadsOf = new Map<number, number[]>();
    for (const p of people) if (p.isHouseholdLead) leadsOf.set(p.householdId, [...(leadsOf.get(p.householdId) ?? []), p.id]);

    const targets = new Map<string, DesiredTarget & { byKey: Map<string, DesiredMember> }>();
    const put = (kind: ListTargetKind, address: string | null | undefined, personId: number | null, email: string | null, reason: string) => {
        const ref = listRef(address);
        const addr = email?.trim();
        if (!ref) return;
        const t = targets.get(`${kind}|${ref}`) ?? { targetKind: kind, targetRef: ref, members: [] as DesiredMember[], byKey: new Map<string, DesiredMember>() };
        targets.set(`${kind}|${ref}`, t);
        if (!addr) return;
        const k = personId === null ? canonicalizeEmail(addr) : `p${personId}`;
        const m = t.byKey.get(k);
        if (m) m.reasons.push(reason);
        else {
            const created = { personId, email: addr, reasons: [reason] };
            t.byKey.set(k, created);
            t.members.push(created);
        }
    };
    const putPerson = (kind: ListTargetKind, address: string | null | undefined, personId: number | null, reason: string) => {
        const p = personId === null ? undefined : byId.get(personId);
        if (!p) return;
        // The target exists even when nobody qualifies, so the engine can empty it.
        put(kind, address, listable(p) ? p.id : null, listable(p) ? p.email : null, reason);
    };

    const settings = await db.boardSettings.findUnique({
        where: { id: 1 },
        select: { membersGoogleGroupEmail: true, newsletterGoogleGroupEmail: true, orgMembershipYearBoundary: true },
    });
    if (listRef(settings?.membersGoogleGroupEmail)) {
        // membershipValidThrough's rule in one query. No boundary set: ACTIVE alone, as coversThrough does.
        const boundary = settings?.orgMembershipYearBoundary;
        const cycle = boundary ? membershipYearCycle(boundary, runDay) : null;
        const active = await db.household.findMany({
            where: { archivedAt: null, orgMembership: { status: "ACTIVE" } },
            select: {
                id: true,
                orgMembership: { select: { processes: { where: settledThisCycleWhere(cycle?.cycleStart.getUTCFullYear() ?? null), select: { id: true }, take: 1 } } },
            },
        });
        const current = new Set<number>();
        for (const h of active) {
            if (!cycle || coveredThrough(cycle, (h.orgMembership?.processes.length ?? 0) > 0) >= runDay) current.add(h.id);
        }
        put("GOOGLE_GROUP", settings?.membersGoogleGroupEmail, null, null, "members");
        for (const p of people) if (current.has(p.householdId)) putPerson("GOOGLE_GROUP", settings?.membersGoogleGroupEmail, p.id, "members");
    }
    if (listRef(settings?.newsletterGoogleGroupEmail)) {
        put("NEWSLETTER", settings?.newsletterGoogleGroupEmail, null, null, "newsletter");
        for (const p of people) putPerson("NEWSLETTER", settings?.newsletterGoogleGroupEmail, p.id, "newsletter");
    }

    const programs = await db.program.findMany({
        where: {
            OR: [
                { participantsGoogleGroupEmail: { not: null } },
                { parentsGoogleGroupEmail: { not: null } },
                { mentorsGoogleGroupEmail: { not: null } },
                { externalGoogleGroupEmail: { not: null } },
            ],
        },
        select: {
            id: true, endAt: true, ongoing: true, leadMentorId: true,
            participantsGoogleGroupEmail: true, parentsGoogleGroupEmail: true, mentorsGoogleGroupEmail: true, externalGoogleGroupEmail: true,
            volunteers: { where: { isCore: true }, select: { personId: true } },
            administrators: { select: { personId: true } },
            participants: { where: ENROLLED_PARTICIPANT, select: { personId: true, status: true } },
            previousRun: { select: { participants: { select: { personId: true } } } },
            nextRun: { select: { startAt: true, reservationNotices: { where: { kind: "RESERVED" }, select: { personId: true } } } },
            externalContacts: { where: { removedAt: null }, select: { email: true } },
        },
    });
    for (const g of programs) {
        const scope = `program:${g.id}`;
        // §2.6: a run counts through endAt; an ongoing run until its next run starts, and its
        // people until then only if carry-over reserved someone (notices outlive a decline).
        const roster = new Set(g.participants.map((x) => x.personId));
        const nextStarted = !!g.nextRun && g.nextRun.startAt <= runDay;
        const carriedOver = !!g.nextRun?.reservationNotices.some((x) => roster.has(x.personId));
        const staffLive = runDay <= g.endAt || (g.ongoing && !nextStarted);
        const live = staffLive || (g.ongoing && !carriedOver);
        // §2.3: ACTIVE counts; RESERVED or PENDING counts only when carried over from the previous run.
        const carried = new Set(g.previousRun?.participants.map((x) => x.personId));
        const enrolled = live ? g.participants.filter((x) => x.status === "ACTIVE" || carried.has(x.personId)).map((x) => x.personId) : [];
        put("GOOGLE_GROUP", g.participantsGoogleGroupEmail, null, null, "");
        put("GOOGLE_GROUP", g.parentsGoogleGroupEmail, null, null, "");
        put("GOOGLE_GROUP", g.mentorsGoogleGroupEmail, null, null, "");
        for (const id of enrolled) {
            putPerson("GOOGLE_GROUP", g.participantsGoogleGroupEmail, id, `${scope}:participant`);
            const child = byId.get(id);
            if (!child || isKnownAdult(child, runDay)) continue;
            for (const lead of leadsOf.get(child.householdId) ?? []) putPerson("GOOGLE_GROUP", g.parentsGoogleGroupEmail, lead, `${scope}:parent`);
        }
        // §2.6: staff are not carried over; they come off when the next run starts.
        if (staffLive) {
            putPerson("GOOGLE_GROUP", g.mentorsGoogleGroupEmail, g.leadMentorId, `${scope}:leader`);
            for (const v of g.volunteers) putPerson("GOOGLE_GROUP", g.mentorsGoogleGroupEmail, v.personId, `${scope}:core`);
            for (const a of g.administrators) putPerson("GOOGLE_GROUP", g.mentorsGoogleGroupEmail, a.personId, `${scope}:administrator`);
        }
        put("GOOGLE_GROUP", g.externalGoogleGroupEmail, null, null, "");
        for (const c of g.externalContacts) put("GOOGLE_GROUP", g.externalGoogleGroupEmail, null, c.email, `${scope}:external`);
    }

    return [...targets.values()].map(({ targetKind, targetRef, members }) => ({ targetKind, targetRef, members }));
}
