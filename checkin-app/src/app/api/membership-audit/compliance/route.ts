import { leadMembersWhere } from "@/lib/household/leads";
import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { bgThresholdForYear, liveMembershipYear } from "@/lib/membership/renewal";
import { membershipYearStart } from "@/lib/programYear";
import { disputingReviews, householdCheckStandings, householdQualifies, loadCheckReviews } from "@/lib/membership/checkStanding";
import { fromWhere, personBgOpen } from "@/lib/membership/lifecycle";
import { isRecheckPolicySet } from "@/lib/membership/bgRecheckPolicy";
import { bgFreshThreshold, personBgVerdict } from "@/lib/membership/personBgCheck";
import { AGREEMENT_OWED_WHERE, agreementYear, householdsLatestPaidYears, membershipYearAt } from "@/lib/membership/personAgreementTriggers";
import { isAdultAsOf } from "@/lib/household/secondLead";
import { LIVE_VISIT } from "@/lib/visit/filters";
import { bgObligatedWhere, ENROLLED_PARTICIPANT, recentProgramWhere } from "@/lib/person/filters";
import { positionHolders } from "@/lib/membership/positionHolders";
import { upcomingCheckLapses } from "@/lib/membership/upcomingCheckLapses";
import { logBackendError } from "@/lib/logger";
import { handler, ApiResponseError } from "@/security/handler";

export const dynamic = "force-dynamic";

/** Calendar day of an instant, UTC — how `@db.Date` columns come back from Prisma. */
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

type StaffRole = "LEADER" | "CORE_VOLUNTEER" | "VOLUNTEER" | "ADMINISTRATOR";
type StaffedProgram = { programId: number; programName: string; role: StaffRole };

const staffed = (program: { id: number; name: string }, role: StaffRole): StaffedProgram =>
    ({ programId: program.id, programName: program.name, role });

/** The people merged INTO this survivor, read from their PersonMerge archive snapshots. */
function mergeSourceIdentities(s: { mergedArchive: { fromId: number; snapshot: unknown }[] }) {
    return s.mergedArchive.map((a) => {
        const snap = (a.snapshot ?? {}) as { name?: string | null; lastBackgroundCheck?: string | null };
        return {
            id: a.fromId,
            name: snap.name ?? null,
            lastBackgroundCheck: snap.lastBackgroundCheck ? new Date(snap.lastBackgroundCheck) : null,
        };
    });
}

/**
 * Board-only, PULL-ONLY membership compliance dashboard: households that have
 * fallen out of compliance but were NOT auto-terminated (the system deliberately
 * never auto-revokes — a human must follow up). Surfaces only what's knowable
 * from real data; there is no GRACE status modeled, so no grace bucket. Reasons:
 *   STALE_BG  — ACTIVE household that no longer qualifies on its people's checks:
 *               no lead's check is valid at the start of the year its application
 *               paid for, or an adult's check is disputed (householdQualifies).
 *               Skipped when the policy is unset (bgRecheckMonths = 0 or no boundary).
 *   REVOKED / DENIED — OrgMembership status.
 *   STUCK_BG_CLEARANCE — a process parked at PENDING_BG_CLEARANCE (paid, never cleared).
 * A household with multiple problems gets all its reason tags.
 *
 * Also returns three PERSON-scoped lists (program people may not sit in a member
 * household, so they can't key on householdId):
 *   peopleNeedingBgCheck — check-obligated people ≥18 whose check is not valid at
 *                          the start of the year they serve. Skipped when the
 *                          policy is unset.
 *   peopleMissingDob     — check-obligated people whose age is unknown (no DOB,
 *                          not declared 25+): data hygiene, NOT bg-needed.
 *   peopleWithDisputedCheck — people whose own check review is rejected, or whose
 *                          rejection was sent back and has not cleared (BG_DISPUTED).
 *                          Listed whatever the policy: a dispute ignores the window.
 *   upcomingLapses       — check-obligated people whose check counts today but not
 *                          at the start of the next membership year, with the day it
 *                          lapses. Says the policy is unset instead of listing.
 *   positionHolders      — everyone holding a volunteer, program-leader, bucket or
 *                          role position, one row per person with their positions
 *                          and whether their check is valid at the start of the
 *                          year they serve. Skipped when the policy is unset.
 * Check-obligated = bgObligatedWhere: program-attached, or holding a position. Being a
 * household lead adds nobody; the household's own check is STALE_BG's.
 *
 * And two lists of background-check dates that trace to no named person:
 *   blanketStamped          — households cleared with no per-adult subject, where
 *                             every lead was stamped. One-time cleanup; narrow
 *                             it with ?bgClearedSince=YYYY-MM-DD.
 *   mergeInheritedBgChecks  — survivors of a person merge who took the merged-away
 *                             record's date. A standing list: it is how the board
 *                             spots a merge of two different people.
 */
export const GET = handler("GET /api/membership-audit/compliance", async ({ req }) => {
    try {
        return { CompliancePage: await complianceAnswer(req) };
    } catch (error) {
        await logBackendError(error, "GET /api/membership-audit/compliance");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});

async function complianceAnswer(req: Request) {
    const now = new Date();
    const today = await orgToday(now);
    const sinceParam = new URL(req.url).searchParams.get("bgClearedSince");
    const since = sinceParam ? new Date(sinceParam) : null;
    const bgClearedSince = since && !Number.isNaN(since.getTime()) ? since : null;
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 } });
    const bgRecheckMonths = settings?.bgRecheckMonths;
    const boundary = settings?.orgMembershipYearBoundary ?? null;
    const liveYear = liveMembershipYear(boundary, today);

    // householdId -> Set<reason>
    const reasons = new Map<number, Set<string>>();
    const add = (householdId: number, reason: string) => {
        const set = reasons.get(householdId) ?? new Set<string>();
        set.add(reason);
        reasons.set(householdId, set);
    };

    // 1. Stale background check — only when the board has configured a window AND a
    //    membership-year boundary. With either half unset no household qualifies, so
    //    skip the whole bucket rather than tag every household.
    //    A household's check is judged at the start of the year its application paid
    //    for, or the live year when no paid application names one.
    if (isRecheckPolicySet(bgRecheckMonths) && boundary && liveYear !== null) {
        const active = await prisma.orgMembership.findMany({
            where: { status: "ACTIVE" },
            select: {
                householdId: true,
                processes: {
                    where: { kind: { in: ["INITIAL", "RENEWAL"] }, status: "ACTIVE" },
                    orderBy: { id: "desc" },
                    take: 1,
                    select: { appliesToYear: true },
                },
            },
        });
        for (const m of active) {
            const threshold = bgThresholdForYear(boundary, bgRecheckMonths, m.processes[0]?.appliesToYear ?? liveYear);
            if (!householdQualifies(await householdCheckStandings(prisma, m.householdId, threshold))) add(m.householdId, "STALE_BG");
        }
    }

    // 2. REVOKED / DENIED memberships — tag which.
    const revokedDenied = await prisma.orgMembership.findMany({
        where: { status: { in: ["REVOKED", "DENIED"] } },
        select: { householdId: true, status: true },
    });
    for (const m of revokedDenied) add(m.householdId, m.status);

    // 3. Stuck at BG clearance — paid but never cleared.
    const stuck = await prisma.orgMembershipProcess.findMany({
        where: { status: "PENDING_BG_CLEARANCE" },
        select: { orgMembership: { select: { householdId: true } } },
    });
    // PENDING_BG_CLEARANCE is a household-process status; orgMembership is always set.
    for (const p of stuck) if (p.orgMembership) add(p.orgMembership.householdId, "STUCK_BG_CLEARANCE");

    // 4. Check-obligated people ≥18 without a fresh background check (warn-only).
    //    Subject = bgObligatedWhere: program attachments, program administrators and
    //    position holders.
    //    A program lead/volunteer may sit in a household that isn't a member household,
    //    so these are person-scoped, NOT folded into the householdId reason map above.
    //    Each person is judged at the start of the latest year they serve, as
    //    positionHolders does: a program's year for a program place, the live year
    //    for a bucket place or role. Age is judged at that same year start.
    //    Skip the whole bucket when the board hasn't set a recheck window or a
    //    membership-year boundary, exactly like STALE_BG — no policy, nothing is stale.
    type PersonRow = {
        personId: number;
        name: string;
        householdId: number;
        programId: number | null;
        programName: string | null;
        reason: string;
        programs?: StaffedProgram[];
    };
    const peopleNeedingBgCheck: PersonRow[] = [];
    const peopleMissingDob: PersonRow[] = [];
    if (isRecheckPolicySet(bgRecheckMonths) && boundary && liveYear !== null) {
        const recent = recentProgramWhere(today);
        const programSelect = { select: { id: true, name: true, appliesToYear: true } };
        // A superset of who the new-member trigger opens for (it takes the
        // program-attached arm only), so every obligation it creates has a row here.
        // The submit action opens or reuses a person's review for anyone listed.
        const people = await prisma.person.findMany({
            where: bgObligatedWhere(today),
            select: {
                id: true,
                name: true,
                householdId: true,
                dateOfBirth: true,
                isDeclaredAdult: true,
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
                        roles: true,
                    },
                },
            },
            orderBy: { name: "asc" },
        });
        for (const p of people) {
            const programYears = [
                ...[...p.programParticipants, ...p.programVolunteers, ...p.instancesLed, ...p.programsAdministered].map((a) => a.program.appliesToYear),
                ...p.programsLed.map((l) => l.appliesToYear),
            ];
            const holdsLivePosition = p._count.budgetOwnersOwned + p._count.budgetOwnerTreasurerships + p._count.roles > 0;
            const year = Math.max(...programYears, ...(holdsLivePosition || !programYears.length ? [liveYear] : []));
            const yearStart = membershipYearStart(boundary, year);
            const verdict = personBgVerdict(p, yearStart, bgFreshThreshold(yearStart, bgRecheckMonths));
            if (verdict === "FRESH" || verdict === "MINOR") continue;
            // One program for context — first attachment found across the five roles.
            const prog =
                p.programParticipants[0]?.program ??
                p.programVolunteers[0]?.program ??
                p.programsLed[0] ??
                p.instancesLed[0]?.program ??
                p.programsAdministered[0]?.program ??
                null;
            const row: PersonRow = {
                personId: p.id,
                name: p.name || `Person #${p.id}`,
                householdId: p.householdId,
                programId: prog?.id ?? null,
                programName: prog?.name ?? null,
                reason: verdict === "DOB_MISSING" ? "DOB_MISSING" : "PERSON_BG_NEEDED",
                programs: [
                    ...p.programsLed.map((l) => staffed(l, "LEADER")),
                    ...p.programsAdministered.map((a) => staffed(a.program, "ADMINISTRATOR")),
                    ...p.programVolunteers.map((v) => staffed(v.program, v.isCore ? "CORE_VOLUNTEER" : "VOLUNTEER")),
                ],
            };
            (verdict === "DOB_MISSING" ? peopleMissingDob : peopleNeedingBgCheck).push(row);
        }
    }

    // 4b. People whose check is disputed, from their own open or blocked check reviews.
    const reviewed = await prisma.orgMembershipProcess.findMany({
        where: { kind: "PERSON_BG", subjectPersonId: { not: null }, ...personBgOpen.where },
        select: { subjectPersonId: true },
    });
    const reviewedIds = [...new Set(reviewed.flatMap((r) => (r.subjectPersonId === null ? [] : [r.subjectPersonId])))];
    const reviewsByPerson = await loadCheckReviews(prisma, reviewedIds);
    const disputedIds = reviewedIds.filter((id) => disputingReviews(reviewsByPerson.get(id) ?? []).length > 0);
    const disputedPeople = disputedIds.length
        ? await prisma.person.findMany({ where: { id: { in: disputedIds } }, select: { id: true, name: true, householdId: true }, orderBy: { name: "asc" } })
        : [];
    const peopleWithDisputedCheck: PersonRow[] = disputedPeople.map((p) => ({
        personId: p.id,
        name: p.name || `Person #${p.id}`,
        householdId: p.householdId,
        programId: null,
        programName: null,
        reason: "BG_DISPUTED",
    }));

    // 4c. Position holders, judged against the start of the year each serves in.
    const positionHolderRows = isRecheckPolicySet(bgRecheckMonths) && settings?.orgMembershipYearBoundary
        ? await positionHolders(prisma, settings.orgMembershipYearBoundary, bgRecheckMonths, today)
        : [];

    // 5. Blanket-stamped background checks: a household clearance with no per-adult
    //    subject, where EVERY lead carries the same `new Date()` that set the
    //    process's bgClearedAt. They are compared by UTC DAY, not instant:
    //    `Person.lastBackgroundCheck` is `@db.Date` and truncates to midnight, while
    //    `bgClearedAt` keeps its time, so an equality join matches nothing at all.
    //    Three classes fall out on their own: single-lead households
    //    (never two matching leads), the fresh-check intake/renewal shortcut (stamps
    //    bgClearedAt without touching any Person, so it matches none), and PERSON_BG
    //    (excluded by subjectPersonId). A clearance under per-adult rules is excluded
    //    by carrying at least one subject-named attestation.
    const clearedProcesses = await prisma.orgMembershipProcess.findMany({
        where: {
            subjectPersonId: null,
            bgClearedAt: bgClearedSince ? { gte: bgClearedSince } : { not: null },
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

    const suspect = clearedProcesses
        .map((p) => ({
            process: p,
            household: p.orgMembership?.household ?? null,
            stamped: (p.orgMembership?.household?.householdMembers ?? []).filter(
                (l) => l.lastBackgroundCheck !== null && utcDay(l.lastBackgroundCheck) === utcDay(p.bgClearedAt!),
            ),
        }))
        .filter((s) => s.household !== null && s.stamped.length > 1 && s.process.attestations.every((a) => a.subjectPersonId === null));

    // A household application carries at most one audit row with newData.bgConsentAt =
    // true, and its actor is whoever marked the household's check started: a lead, or a
    // board member. A lead who marked it is the best evidence available of who actually
    // went to Averity — labelled for the board, never pre-selected and never auto-cleared.
    const consentActorByProcess = new Map<number, number>();
    if (suspect.length) {
        const logs = await prisma.auditLog.findMany({
            where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: suspect.map((s) => s.process.id) } },
            select: { affectedEntityId: true, actorId: true, newData: true },
        });
        for (const l of logs) {
            if ((l.newData as { bgConsentAt?: boolean } | null)?.bgConsentAt === true) {
                consentActorByProcess.set(l.affectedEntityId, l.actorId);
            }
        }
    }
    const blanketStamped = suspect.map(({ process, household, stamped }) => {
        const consentActorId = consentActorByProcess.get(process.id) ?? null;
        return {
            processId: process.id,
            householdId: household!.id,
            householdName: household!.name || `Household #${household!.id}`,
            bgClearedAt: process.bgClearedAt!.toISOString(),
            // Who recorded consent is only useful as "was it one of these leads" — the
            // actor's own name would be the board member on the backstop path, which
            // tells the board nothing about which report was reviewed.
            consentRecorded: consentActorId !== null,
            leads: stamped.map((l) => ({
                personId: l.id,
                name: l.name || l.email || `Person #${l.id}`,
                email: l.email,
                likelySubject: consentActorId === l.id,
            })),
        };
    });

    // 6. Background-check dates that arrived through a person merge, which takes the
    //    later of the two dates unconditionally. Unlike the blanket stamps this list is
    //    standing: every merge can add a row, and it is how the board spots a merge of
    //    two different people.
    //
    //    A merge deletes the merged-away Person row, so the PersonMerge archive is
    //    the source for both the predicate and `fromName`. `mergedArchive: { some: {} }`
    //    is unfiltered because the date lives inside a Json blob — the match happens
    //    below, over a handful of rows.
    const survivors = await prisma.person.findMany({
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
    const dateMatches = survivors.map((s) => ({
        survivor: s,
        matches: mergeSourceIdentities(s).filter((m) => m.lastBackgroundCheck?.getTime() === s.lastBackgroundCheck!.getTime()),
    }));
    // A merge chain (A into B, then B into C) leaves several rows on C holding A's
    // date; the one to name is the record whose own check review cleared.
    const chainIds = dateMatches.filter((r) => r.matches.length > 1).flatMap((r) => r.matches.map((m) => m.id));
    const clearedIds = new Set<number>();
    if (chainIds.length) {
        const clearances = await prisma.auditLog.findMany({
            where: {
                tableName: "OrgMembershipProcess",
                newData: { path: ["bgCleared"], equals: true },
                OR: chainIds.map((id) => ({ newData: { path: ["subjectPersonId"], equals: id } })),
            },
            select: { newData: true },
        });
        for (const c of clearances) clearedIds.add((c.newData as { subjectPersonId: number }).subjectPersonId);
    }
    // Earliest merge first among cleared records; with none cleared, the earliest matching merge.
    const mergeInheritedBgChecks = dateMatches
        .map(({ survivor, matches }) => ({ survivor, source: matches.find((m) => clearedIds.has(m.id)) ?? matches[0] }))
        .filter((r) => r.source !== undefined)
        .map(({ survivor, source }) => ({
            personId: survivor.id,
            name: survivor.name || survivor.email || `Person #${survivor.id}`,
            householdId: survivor.householdId,
            lastBackgroundCheck: survivor.lastBackgroundCheck!.toISOString(),
            fromName: source!.name || `Person #${source!.id}`,
        }));

    // 7. Individual membership agreements. Independent of the BG recheck policy —
    //    this is a signature obligation, not a check.
    //    - awaiting: opened and not yet signed. The board's chase list.
    //    - freeTimeWithoutAgreement: adults who aren't a household lead, in a member
    //      household, and checked in outside any program this year with no agreement signed this year and none
    //      open (an open one is on the awaiting list). Nothing opens at the door; the
    //      board decides.
    const openAgreements = await prisma.orgMembershipProcess.findMany({
        where: { kind: "PERSON_AGREEMENT", status: "PENDING_EXTERNAL_ACTION" },
        select: { membershipYear: true, subjectPerson: { select: { id: true, name: true, householdId: true } } },
    });
    const peopleAwaitingAgreement: (PersonRow & { agreementYear: number | null })[] = openAgreements
        .filter((p) => p.subjectPerson)
        .map((p) => ({
            personId: p.subjectPerson!.id,
            name: p.subjectPerson!.name || `Person #${p.subjectPerson!.id}`,
            householdId: p.subjectPerson!.householdId,
            programId: null,
            programName: null,
            reason: "AGREEMENT_OUTSTANDING",
            agreementYear: p.membershipYear,
        }));

    // The people the automatic rule asks to sign, over the year the yearly pass uses. With no
    // boundary configured there is no membership year, and the list is empty, as the pass is.
    const agreementSince = boundary ? membershipYearAt(boundary, today).start : null;
    const freeTimeVisits = agreementSince ? await prisma.visit.findMany({
        where: {
            ...LIVE_VISIT,
            associatedEventId: null,
            arrivedAt: { gte: agreementSince },
            person: {
                ...AGREEMENT_OWED_WHERE,
                household: { ...AGREEMENT_OWED_WHERE.household, archivedAt: null },
                OR: [{ isDeclaredAdult: true }, { dateOfBirth: { not: null } }],
                personBgProcesses: { none: { kind: "PERSON_AGREEMENT", ...fromWhere("PENDING_EXTERNAL_ACTION") } },
            },
        },
        select: { arrivedAt: true, person: { select: { id: true, name: true, householdId: true, dateOfBirth: true, isDeclaredAdult: true } } },
        orderBy: { arrivedAt: "desc" },
    }) : [];
    // An agreement signed for the household's latest paid year counts; one for any other year does not.
    const paidYears = await householdsLatestPaidYears([...new Set(freeTimeVisits.map((v) => v.person.householdId))]);
    const signedAgreements = freeTimeVisits.length ? await prisma.orgMembershipProcess.findMany({
        where: { kind: "PERSON_AGREEMENT", contractSignedAt: { not: null }, subjectPersonId: { in: [...new Set(freeTimeVisits.map((v) => v.person.id))] } },
        select: { subjectPersonId: true, membershipYear: true },
    }) : [];
    const signedFor = (personId: number, householdId: number) =>
        signedAgreements.some((a) => a.subjectPersonId === personId && agreementYear(a.membershipYear) === paidYears.get(householdId));
    const lastFreeVisit = new Map<number, (typeof freeTimeVisits)[number]>();
    for (const v of freeTimeVisits) {
        if (!lastFreeVisit.has(v.person.id) && isAdultAsOf(v.person, today) && !signedFor(v.person.id, v.person.householdId)) lastFreeVisit.set(v.person.id, v);
    }
    const peopleFreeTimeWithoutAgreement = [...lastFreeVisit.values()].map((v) => ({
        personId: v.person.id,
        name: v.person.name || `Person #${v.person.id}`,
        householdId: v.person.householdId,
        programId: null,
        programName: null,
        reason: "FREE_TIME_WITHOUT_AGREEMENT",
        lastVisitAt: v.arrivedAt.toISOString(),
    }));

    const agreementLists = { peopleAwaitingAgreement, peopleFreeTimeWithoutAgreement };
    const upcomingLapses = await upcomingCheckLapses(settings, today);

    if (reasons.size === 0) {
        return { households: [], peopleNeedingBgCheck, peopleMissingDob, peopleWithDisputedCheck, positionHolders: positionHolderRows, upcomingLapses, blanketStamped, mergeInheritedBgChecks, ...agreementLists };
    }

    const households = await prisma.household.findMany({
        where: { id: { in: [...reasons.keys()] } },
        select: {
            id: true,
            name: true,
            householdMembers: {
                where: leadMembersWhere(),
                select: { id: true, name: true, phone: true, email: true, lastBackgroundCheck: true },
            },
        },
        orderBy: { name: "asc" },
    });

    const result = households.map((h) => {
        const checks = h.householdMembers
            .map((p) => p.lastBackgroundCheck)
            .filter((d): d is Date => d !== null);
        // Most recent lead check — the date the board is chasing on a STALE_BG row.
        const lastBackgroundCheck = checks.length
            ? checks.reduce((a, b) => (a > b ? a : b)).toISOString()
            : null;
        return {
            id: h.id,
            name: h.name || `Household #${h.id}`,
            reasons: [...(reasons.get(h.id) ?? [])],
            lastBackgroundCheck,
            leads: h.householdMembers.map((p) => ({
                id: p.id,
                name: p.name,
                phone: p.phone,
                email: p.email,
            })),
        };
    });

    return { households: result, peopleNeedingBgCheck, peopleMissingDob, peopleWithDisputedCheck, positionHolders: positionHolderRows, upcomingLapses, blanketStamped, mergeInheritedBgChecks, ...agreementLists };
}
