import prisma from "@/lib/prisma";
import { VALID_CONTACT_WHERE } from "@/lib/emergencyContacts/valid";
import type { OrgMembershipProcessStatus, Prisma, TrustedAdultReviewStatus } from "@/generated/prisma/client";
import type { AuthenticatedUser } from "@/types/auth";
import { countHouseholdsMissingValidContact } from "@/lib/membership/householdsMissingContact";
import { canReviewBackgroundChecks, reviewQueueCounts } from "@/lib/membership/review";
import { awaitingBgReview, openProcess, refundableApplication, SETTLES_ON_SIGNATURE } from "@/lib/membership/lifecycle";
import { getLeadConflicts } from "@/lib/attendanceConflicts";
import { pickAddress, validateAddress } from "@/lib/address";
import { emailAddressChecks, emailFromCheck, getConfigHealth, openConfigIssues, REQUIRED_EMAIL_SELECT } from "@/lib/configHealth";
import { countUnhealthyCronJobs } from "@/lib/cronRuns";
import { countProblems } from "@/lib/problems";
import { postingAging } from "@/lib/finance/postingAging";
import { WAIT_WARNING_DAYS } from "@checkin/quickbooks";
import { programCheckoutBrokenWhere } from "@/lib/programCheckout";
import { isProgramStoreClosed } from "@/lib/programs/storeClosed";
import { UNCLAIMED_HOUSEHOLD_WHERE } from "@/lib/household/filters";
import { isRecheckPolicySet } from "@/lib/membership/bgRecheckPolicy";
import { STATES, type ProgramParticipantStatus } from "@/lib/programs/enrollmentState";
import { householdPaymentViewer, seesHouseholdPaymentStatus } from "@/lib/programs/paymentVisibility";
import { visibleProgramClauses } from "@/lib/programs/visibility";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { expiringApprovals } from "@/lib/trusted-adult/filters";
import { buildingLink } from "@/lib/kioskSeen";
import { collectLibraryCounts, type LibraryCounts } from "@/lib/navLibraryCounts";
import { orgToday, resolveDisplayTimezone } from "@/lib/appSettings";
import { liveMembershipYear } from "@/lib/membership/renewal";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { householdLeadsWhere } from "@/lib/household/leads";
import { ownHouseholdProcesses } from "@/lib/membership/ownHouseholdReviews";
import { openPaymentProblems } from "@/lib/membership/notifications";
import { unfinishedSends, type UnfinishedSends } from "@/lib/outreach/unfinished";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

/**
 * Aggregate "things to do" counts for the left-nav badges. Every count is scoped
 * to what the *viewer can actually resolve* — see docs/plan: member keys count
 * only member/household actions, the admin block only the board's own queue.
 * Items blocked on someone else are deliberately excluded (they'd be noise).
 *
 * Predicates are composed from the existing domain modules rather than re-derived:
 *   - membership phases   -> src/lib/membership/phases.ts (member-actionable set)
 *   - renewal             -> PENDING_RENEWAL (member clicks "begin renewal")
 *   - trusted-adult expiry  -> src/lib/trusted-adult/filters.ts (expiringApprovals)
 *   - emergency contact   -> same gap the onboarding-status route reports
 */

// Membership process statuses the household itself must act on. Mirrors
// IN_FLIGHT_INITIAL_STATUSES minus the reviewer/board states, plus the
// member-driven PENDING_RENEWAL. PENDING_REFUND is the board's: it counts in
// the board's awaiting-refund total.
const MEMBER_ACTIONABLE_MEMBERSHIP: OrgMembershipProcessStatus[] = ["INTAKE", "PENDING_EXTERNAL_ACTION", "PENDING_PAYMENT", "PENDING_RENEWAL"];

// Membership statuses the board itself can act on. The board's only
// membership-queue action is resetting a BLOCKED application
// (see boardResetReview in src/lib/membership/review.ts).
// PENDING_BG_REVIEW / RENEWAL_PENDING_BG are background-check-reviewer (RBAC,
// role isBackgroundCheckReviewer) work, counted by reviewQueueCounts
// (src/lib/membership/review.ts) — NOT the board. The board can
// still SEE those in the applications list, but they don't count here.
const BOARD_ACTIONABLE_MEMBERSHIP: OrgMembershipProcessStatus[] = ["BLOCKED"];

const APPROVED_STATUSES: TrustedAdultReviewStatus[] = ["APPROVED"];

/** A single actionable item: what to do, and where to go to do it. */
export type TodoItem = { key: string; label: string; href: string };

export type TodoCounts = {
    // Member buckets are itemized so the UI can show *what* is due, not just a number.
    // `programs` = enrollments the household must still pay for (actionable, green).
    // `programsAwaitingFinance` = enrollments whose payment plan was sent to finance
    // and not yet approved — blocked on finance, so a gray informational count, not a todo.
    member: { household: TodoItem[]; programs: TodoItem[]; programsAwaitingFinance: number };
    // Informational gray badges (not action items): live building occupancy and
    // how many of the programs the caller can see are currently running.
    building: number;
    // Of the people currently in the building, how many belong to the caller's
    // household — lets the Attendance badge show "mine" (green) vs "others" (gray).
    buildingHousehold: number;
    // False when the kiosk hasn't been heard from recently: the building counts
    // are the visit record, not confirmed occupancy, and are not shown.
    buildingReachable: boolean;
    activePrograms: number;
    // Admin keys stay numeric — each admin nav link already deep-links to a page
    // that lists its own queue, so the number is enough.
    // `membership` = board-actionable (BLOCKED, green). `applicationsTotal` =
    // every open application, the gray count shown on the Applications tab —
    // mirrors what /api/membership-ops/applications lists. `applicationsIncomplete` =
    // the part of that total still missing a signature, or a cleared check for a
    // check reviewer (red). `applicationsAwaitingRefund` = paid applications of DENIED
    // households the board can still "Record refund" on (red).
    // `brokenEmails` = people whose email Resend has reported as undeliverable
    // (bounce/complaint) and no later delivery has cleared — see webhooks/resend.
    // Red pill on the Membership Ops nav item + the Manage Memberships (households) tab.
    // `settingsMisconfig` = how many required membership settings are still unset: the
    // volunteer discount code, the re-check interval, the boundary, the live year's
    // variant row, and each membership fee. Red pill on the Settings nav + Membership Settings tab.
    // `programsMisconfig` = how many programs have a price but no matching Shopify variant
    // (paid enrollment silently can't check out). Red pill on the Program Ops Programs tab.
    // `openPaymentExceptions` = reconciler-detected payment problems (OPEN or
    // ACKNOWLEDGED) awaiting board action — green pill on the Finance Ops Payment
    // problems tab; 0 for anyone off the Board.
    admin?: { membership: number; applicationsTotal: number; applicationsIncomplete: number; applicationsAwaitingRefund: number; trustedAdults: number; householdsMissingContact: number; unclaimedHouseholds: number; brokenEmails: number; settingsMisconfig: number; programsMisconfig: number; openPaymentExceptions: number };
    // Finance holders' queue: open scholarship / payment-plan requests they decide,
    // `paymentPlanPending` on a program place and `membershipPaymentPlanPending` on
    // membership. Green pills on the Revenue Ops nav and its two payment-plan tabs.
    // `qbPostingAged` = records waiting to post to QuickBooks longer than `qbWaitWarningDays`
    // (lib/finance/postingAging.ts). Red pill on the Books map tab.
    finance?: { paymentPlanPending: number; membershipPaymentPlanPending: number; qbPostingAged: number; qbWaitWarningDays: number };
    // Infra-health gaps (admins + board only). Both halves drive the ONE red System
    // Status nav badge; the full detail lives at /api/system-status/config-health.
    // `openIssues` = failing system-config checks (e.g. Zoho e-sign unconfigured) —
    // synchronous env presence checks, see lib/configHealth.ts.
    // `unhealthyCronJobs` = cron sweeps that are late against their CRON_SCHEDULES
    // entry OR whose latest run could not process every row.
    // Both mean "go look at Scheduled Jobs"; the panel says which. Computed here
    // rather than in getConfigHealth() because it needs a DB read and that function
    // is deliberately synchronous. See lib/cronRuns.ts.
    // `stuckProblems` = Problems list items stuck more than a day, undismissed, plus
    // one per library whose items could not be read (countProblems in lib/problems.ts).
    configHealth?: { openIssues: number; unhealthyCronJobs: number; stuckProblems: number };
    // Background-check reviewer surface (reviewers + board, per-viewer). `canActOn`
    // = applications this reviewer may attest now (green). `approvedAwaitingSecond`
    // = ones they approved that still need a second reviewer (gray).
    review?: { canActOn: number; approvedAwaitingSecond: number };
    // Lead surface: programs the caller runs (program.leadMentorId). Present only
    // when they lead ≥1 program — drives the "Programs I Lead" nav item's
    // visibility and its green badge (sum of pending attendance to confirm).
    // `pending` mirrors the post-event email's targets (ended events not yet
    // confirmed), deep-linked to the existing confirm screen. No new capability.
    // `conflicts` = overlapping-visit conflicts across the caller's led programs;
    // drives the red badge on the "Programs I Lead" nav item and the Conflicts subtab.
    lead?: { programs: LedProgram[]; conflicts?: number };
    // Outreach senders (board, sysadmin, operations): queued items left in bulk email sends
    // idle past UNFINISHED_IDLE_MS, and those sends' item totals. Absent when none is unfinished.
    outreach?: UnfinishedSends;
    // Per-library pill counts from the providers in lib/navLibraryCounts.ts, keyed
    // by library then by count name. A library is absent when the viewer cannot see
    // it, its provider failed, or none is registered; the block is absent when empty.
    libraries?: LibraryCounts;
    // Libraries the board has released (BoardSettings.releasedLibraries) — the nav's
    // UI-only pre-release gate, see lib/libraryRelease.ts.
    releasedLibraries?: string[];
};

/** The todo-counts route's body: the counts, and the person they were read for. */
export type TodoCountsResponse = TodoCounts & { personId: number };

/** RSVP tally (Yes/Maybe/No; NO_RESPONSE omitted). */
export type RsvpTally = { yes: number; maybe: number; no: number };

/** One upcoming session, with RSVP tallies split by roster role. */
export type UpcomingSession = { eventId: number; name: string; startAt: string; participants: RsvpTally; volunteers: RsvpTally };

export type LedProgram = {
    id: number;
    name: string;
    /** Every place not withdrawn, as the program's own page counts them; `unpaid` and `reserved` are part of it. */
    totalEnrolled: number;
    unpaid: number;
    reserved: number;
    pending: TodoItem[];
    upcoming: UpcomingSession[];
};

// What a member-actionable membership process means, in plain terms.
const MEMBERSHIP_TODO_LABEL: Record<string, string> = {
    INTAKE: "Finish your membership application",
    PENDING_EXTERNAL_ACTION: "Sign your membership contract and background-check consent",
    PENDING_PAYMENT: "Pay your membership fee",
    PENDING_RENEWAL: "Confirm your membership renewal",
};

/** The nav todo counts for one signed-in viewer, each section scoped to what they can resolve. */
export async function todoCounts(user: AuthenticatedUser): Promise<TodoCounts> {
    const member = await memberCounts(user);
    const result: TodoCounts = { member, ...(await buildingCounts(user)) };

    const lead = await leadCounts(user.id);
    if (lead) result.lead = lead;

    if (hasAnyRole(user, SYSADMIN_OR_BOARD)) {
        const { admin, configHealth } = await boardCounts(user);
        result.admin = admin;
        result.configHealth = configHealth;
    }

    if (user.isBoardMember || user.isSysadmin || user.isOperations) {
        const outreach = await unfinishedSends();
        if (outreach) result.outreach = outreach;
    }

    if (user.isFinance === true) result.finance = await financeCounts();

    // canReviewBackgroundChecks: explicit reviewers + board (implicit). Returns
    // zeros for non-reviewers, so gate on the role to avoid the query entirely.
    if (canReviewBackgroundChecks(user)) {
        result.review = await reviewQueueCounts(user.id);
    }

    const libraries = await collectLibraryCounts(user, result.releasedLibraries);
    if (libraries) result.libraries = libraries;

    return result;
}

/** Member surface: todos scoped to the caller's household. */
async function memberCounts(user: AuthenticatedUser): Promise<TodoCounts["member"]> {
    const householdTodos: TodoItem[] = [];
    const programTodos: TodoItem[] = [];
    // PENDING enrollments whose payment plan is awaiting finance approval — not the
    // household's action, so counted (gray) rather than listed as a todo.
    let programsAwaitingFinance = 0;

    if (!user.householdId) return { household: householdTodos, programs: programTodos, programsAwaitingFinance };

    const now = new Date();

    const householdId = user.householdId;
    const members = await prisma.person.findMany({
        where: { householdId },
        select: { id: true },
    });
    const memberIds = members.map((m) => m.id);

    // From the DB, not the session claim, so a lead change applies at once.
    const [isLead, paymentViewer] = await Promise.all([
        prisma.person.findFirst({
            where: { id: user.id, ...householdLeadsWhere(householdId) },
            select: { id: true },
        }).then((p) => p !== null),
        householdPaymentViewer(user.id),
    ]);
    const paysForHousehold = seesHouseholdPaymentStatus(paymentViewer);

    const [hh, leadsMissingPhone, membersMissingAge, membershipProcs, trustedAdultAction, trustedAdultApprovals, pendingPrograms] = await Promise.all([
        isLead
            ? prisma.household.findUnique({
                  where: { id: householdId },
                  select: {
                      // Address fields: a missing/invalid address (per validateAddress,
                      // the same check the household form runs) is a lead-actionable todo.
                      line1: true,
                      line2: true,
                      city: true,
                      state: true,
                      postalCode: true,
                      // A household needs the todo when it has no valid (non-member,
                      // complete) emergency contact. Emergency contacts are their own entity.
                      emergencyContacts: {
                          where: VALID_CONTACT_WHERE,
                          select: { id: true },
                          take: 1,
                      },
                  },
              })
            : Promise.resolve(null),
        // A household lead with no phone on file is an actionable gap — the
        // page highlights the member box; this drives the nav badge count.
        isLead
            ? prisma.person.findMany({
                  where: { ...householdLeadsWhere(householdId), OR: [{ phone: null }, { phone: "" }] },
                  select: { id: true, name: true },
              })
            : Promise.resolve([]),
        // A member with no DoB and no 25+ declaration shows "Age Unavailable"
        // on the household page; the lead must add one or the other.
        isLead
            ? prisma.person.findMany({
                  where: { householdId, dateOfBirth: null, isDeclaredAdult: false },
                  select: { id: true, name: true },
              })
            : Promise.resolve([]),
        // A fee awaiting a payment-plan decision is the Board's to act on, not the household's.
        prisma.orgMembershipProcess.findMany({
            where: { orgMembership: { householdId }, status: { in: MEMBER_ACTIONABLE_MEMBERSHIP }, NOT: { status: "PENDING_PAYMENT", isPaymentPlanRequested: true } },
            select: { id: true, status: true },
        }),
        // Only a lead can open the trusted adults page or answer, renew or withdraw there.
        isLead
            ? prisma.trustedAdultReview.count({
                  where: { householdId, status: "PENDING_SUBJECT_ACTION" },
              })
            : Promise.resolve(0),
        // ALL of the household's approvals, not just the ones in the window:
        // expiringApprovals collapses each adult to their current authorization
        // (latest reviewBy) so an adult renewed early — a live renewal outliving a
        // stale in-window row — isn't nagged to renew someone they already renewed.
        isLead
            ? prisma.trustedAdultReview.findMany({
                  where: { householdId, status: { in: APPROVED_STATUSES }, reviewBy: { not: null } },
                  select: { trustedAdultId: true, reviewBy: true, id: true },
                  orderBy: { id: "asc" },
              })
            : Promise.resolve([]),
        // Only the places this person may pay for: a household lead's household, or their own place.
        paymentViewer?.paysOwnPlace
            ? prisma.programParticipant.findMany({
                  where: { personId: paysForHousehold ? { in: memberIds } : user.id, status: "PENDING" },
                  select: { programId: true, feeHelpRequest: true, program: { select: { name: true } } },
              })
            : Promise.resolve([]),
    ]);

    if (!!hh && hh.emergencyContacts.length === 0) {
        householdTodos.push({ key: "emergency-contact", label: "Add a household emergency contact", href: "/my-household#emergency-contact" });
    }
    if (!!hh && Object.keys(validateAddress(pickAddress(hh))).length > 0) {
        householdTodos.push({ key: "household-address", label: "Add or complete your household address", href: "/my-household" });
    }
    for (const l of leadsMissingPhone) {
        householdTodos.push({ key: `lead-phone-${l.id}`, label: `Add a phone number for ${l.name ?? "the household lead"}`, href: "/my-household" });
    }
    for (const m of membersMissingAge) {
        householdTodos.push({ key: `member-age-${m.id}`, label: `Add a date of birth for ${m.name ?? "a household member"}`, href: "/my-household" });
    }
    for (const p of membershipProcs) {
        householdTodos.push({
            key: `membership-${p.id}`,
            label: MEMBERSHIP_TODO_LABEL[p.status] ?? "Continue your membership application",
            href: "/membership",
        });
    }
    for (let i = 0; i < trustedAdultAction; i++) {
        householdTodos.push({ key: `trusted-adult-action-${i}`, label: "Respond to the board's request on a trusted adult", href: "/trusted-adults" });
    }
    const trustedAdultExpiring = expiringApprovals(trustedAdultApprovals, now, await resolveDisplayTimezone()).length;
    for (let i = 0; i < trustedAdultExpiring; i++) {
        householdTodos.push({ key: `trusted-adult-expiring-${i}`, label: "Renew an expiring trusted adult", href: "/trusted-adults" });
    }
    for (const p of pendingPrograms) {
        // An open fee-help request → blocked on finance, not the household. Only a lead is told of it.
        if (p.feeHelpRequest === "OPEN") {
            if (paysForHousehold) programsAwaitingFinance++;
            continue;
        }
        programTodos.push({
            key: `program-${p.programId}`,
            label: `Complete enrollment for ${p.program?.name ?? "a program"}`,
            href: `/programs/${p.programId}`,
        });
    }

    return { household: householdTodos, programs: programTodos, programsAwaitingFinance };
}

/** Informational counts, not scoped to the caller beyond their own household's presence and the programs they can see. */
async function buildingCounts(user: AuthenticatedUser): Promise<Pick<TodoCounts, "building" | "buildingHousehold" | "buildingReachable" | "activePrograms" | "releasedLibraries">> {
    const [building, buildingHousehold, activePrograms, releaseSettings] = await Promise.all([
        prisma.visit.count({ where: { departedAt: null, deletedAt: null } }),
        user.householdId
            ? prisma.visit.count({ where: { departedAt: null, deletedAt: null, person: { householdId: user.householdId } } })
            : Promise.resolve(0),
        visibleProgramClauses({ id: user.id, seesAll: hasAnyRole(user, SYSADMIN_OR_BOARD) }).then((visible) => prisma.program.count({ where: { AND: [{ phase: "RUNNING" }, ...visible] } })),
        prisma.boardSettings.findUnique({ where: { id: 1 }, select: { releasedLibraries: true } }),
    ]);
    return {
        building,
        buildingHousehold,
        buildingReachable: buildingLink().reachable,
        activePrograms,
        releasedLibraries: releaseSettings?.releasedLibraries ?? [],
    };
}

/**
 * Lead surface: programs the caller runs as lead mentor, or undefined when they lead none.
 * Same targets as the post-event email (src/lib/postEventEmails.ts): events that have
 * ended with attendance not yet confirmed. Each item deep-links to the existing confirm
 * screen — no new capability, no new PII.
 */
async function leadCounts(userId: number): Promise<TodoCounts["lead"]> {
    const ledPrograms = await prisma.program.findMany({
        where: { leadMentorId: userId },
        select: { id: true, name: true },
    });
    if (ledPrograms.length === 0) return undefined;

    const ledIds = ledPrograms.map((p) => p.id);
    const now = new Date();
    const [pendingEvents, enrolledCounts, futureEvents, volunteerRows, conflicts] = await Promise.all([
        prisma.event.findMany({
            where: { programId: { in: ledIds }, endAt: { lte: now }, attendanceConfirmedAt: null },
            select: { id: true, name: true, programId: true },
            orderBy: { endAt: "asc" },
        }),
        // Enrolled places per program, split by status.
        prisma.programParticipant.groupBy({
            by: ["programId", "status"],
            where: { programId: { in: ledIds }, ...ENROLLED_PARTICIPANT },
            _count: { personId: true },
        }),
        // All upcoming sessions, ascending; we keep the next 3 per program below.
        prisma.event.findMany({
            where: { programId: { in: ledIds }, startAt: { gt: now } },
            select: { id: true, name: true, startAt: true, programId: true },
            orderBy: { startAt: "asc" },
        }),
        // Volunteer roster per program — used to split RSVP tallies by role.
        prisma.programVolunteer.findMany({
            where: { programId: { in: ledIds } },
            select: { programId: true, personId: true },
        }),
        getLeadConflicts(userId),
    ]);
    // (programId, personId) keys that belong to a volunteer; everyone else on a roster is a participant.
    const volunteerKeys = new Set(volunteerRows.map((v) => `${v.programId}:${v.personId}`));

    const pendingByProgram = new Map<number, TodoItem[]>();
    for (const e of pendingEvents) {
        if (e.programId === null) continue;
        const items = pendingByProgram.get(e.programId) ?? [];
        items.push({
            key: `attendance-${e.id}`,
            label: `Confirm attendance for ${e.name}`,
            href: `/program-ops/sessions/${e.id}?from=programs-i-lead`,
        });
        pendingByProgram.set(e.programId, items);
    }

    const placesIn = (programId: number, status?: ProgramParticipantStatus) => enrolledCounts
        .filter((g) => g.programId === programId && (!status || g.status === status))
        .reduce((sum, g) => sum + g._count.personId, 0);

    // Next 3 future sessions per program (futureEvents is already startAt-asc).
    const upcomingByProgram = new Map<number, { id: number; name: string; startAt: Date }[]>();
    for (const e of futureEvents) {
        if (e.programId === null) continue;
        const list = upcomingByProgram.get(e.programId) ?? [];
        if (list.length < 3) list.push({ id: e.id, name: e.name, startAt: e.startAt });
        upcomingByProgram.set(e.programId, list);
    }

    // RSVP rows for just those next-3 events. Raw rows (not groupBy) so each
    // response can be bucketed volunteer-vs-participant by its (program, participant) key.
    const upcomingEventIds = [...upcomingByProgram.values()].flat().map((e) => e.id);
    const eventProgram = new Map<number, number>();
    for (const [programId, evs] of upcomingByProgram) for (const e of evs) eventProgram.set(e.id, programId);
    const rsvpRows = upcomingEventIds.length
        ? await prisma.rSVP.findMany({
              where: { eventId: { in: upcomingEventIds } },
              select: { eventId: true, personId: true, status: true },
          })
        : [];
    // A participant's RSVP counts only while they are enrolled; the lead's and volunteers' always count.
    const enrolledKeys = new Set(
        rsvpRows.length
            ? (await prisma.programParticipant.findMany({
                  where: { programId: { in: ledIds }, personId: { in: [...new Set(rsvpRows.map((r) => r.personId))] }, ...ENROLLED_PARTICIPANT },
                  select: { programId: true, personId: true },
              })).map((p) => `${p.programId}:${p.personId}`)
            : [],
    );
    const emptyTally = (): { participants: RsvpTally; volunteers: RsvpTally } => ({
        participants: { yes: 0, maybe: 0, no: 0 },
        volunteers: { yes: 0, maybe: 0, no: 0 },
    });
    const tallyByEvent = new Map<number, { participants: RsvpTally; volunteers: RsvpTally }>();
    for (const r of rsvpRows) {
        const t = tallyByEvent.get(r.eventId) ?? emptyTally();
        const key = `${eventProgram.get(r.eventId)}:${r.personId}`;
        if (!volunteerKeys.has(key) && r.personId !== userId && !enrolledKeys.has(key)) continue;
        const bucket = volunteerKeys.has(key) ? t.volunteers : t.participants;
        if (r.status === "ATTENDING") bucket.yes += 1;
        else if (r.status === "MAYBE") bucket.maybe += 1;
        else if (r.status === "NOT_ATTENDING") bucket.no += 1;
        tallyByEvent.set(r.eventId, t);
    }

    return {
        programs: ledPrograms.map((p) => ({
            id: p.id,
            name: p.name,
            totalEnrolled: placesIn(p.id),
            unpaid: placesIn(p.id, "PENDING"),
            reserved: placesIn(p.id, "RESERVED"),
            pending: pendingByProgram.get(p.id) ?? [],
            upcoming: (upcomingByProgram.get(p.id) ?? []).map((e) => {
                const t = tallyByEvent.get(e.id) ?? emptyTally();
                return { eventId: e.id, name: e.name, startAt: e.startAt.toISOString(), participants: t.participants, volunteers: t.volunteers };
            }),
        })),
        conflicts: conflicts.length,
    };
}

/**
 * How many of the two membership fees are unset. A fee of 0 is unset: every
 * membership is paid through the store, so no family's fee is $0.
 */
export function membershipFeesUnset(settings: { standardMembershipFeeCents: number; volunteerMembershipFeeCents: number } | null | undefined): number {
    return (settings?.standardMembershipFeeCents ? 0 : 1) + (settings?.volunteerMembershipFeeCents ? 0 : 1);
}

/**
 * 1 when the live year on `today`, an org calendar day, has no variant row, else 0.
 * The coming year becomes live when its renewal window opens, so its missing variant
 * counts from then. With no boundary there is no year to ask about.
 */
export async function liveYearVariantUnset(boundary: Date | null | undefined, today: Date): Promise<number> {
    const live = liveMembershipYear(boundary, today);
    if (live === null) return 0;
    const row = await prisma.membershipYearVariant.findUnique({ where: { membershipYear: live }, select: { membershipYear: true } });
    return row ? 0 : 1;
}

/**
 * Open applications past intake still missing a signature, or (for check
 * reviewers) a cleared check. Leaves out unstarted renewals, BLOCKED rows (in the
 * board's `membership` count), refund-owed rows (in `applicationsAwaitingRefund`)
 * and check reviews (in the review queue's own pills).
 */
export function applicationsIncompleteWhere(reviewsChecks: boolean): Prisma.OrgMembershipProcessWhereInput {
    return {
        AND: [
            openProcess.where,
            { status: { notIn: ["INTAKE", "PENDING_RENEWAL", "BLOCKED", "PENDING_REFUND"] } },
            { NOT: awaitingBgReview.where },
            {
                OR: [
                    { kind: { not: "PERSON_BG" }, contractSignedAt: null },
                    ...(reviewsChecks ? [{ kind: { notIn: [...SETTLES_ON_SIGNATURE] }, bgClearedAt: null }] : []),
                ],
            },
        ],
    };
}

/** Board surface: the board's own queue plus infra health. Callers gate on sysadmin or board. */
async function boardCounts(user: AuthenticatedUser): Promise<Required<Pick<TodoCounts, "admin" | "configHealth">>> {
    const own = await ownHouseholdProcesses(prisma, user.id);
    const [membership, applicationsTotal, applicationsIncomplete, applicationsAwaitingRefund, trustedAdults, householdsMissingContact, unclaimedHouseholds, brokenEmails, programsMisconfig, openPaymentExceptions, boardSettings, unhealthyCronJobs, stuckProblems] = await Promise.all([
        prisma.orgMembershipProcess.count({
            where: { status: { in: BOARD_ACTIONABLE_MEMBERSHIP }, id: { notIn: own.reviews } },
        }),
        // Every open application, the same rows the Applications page lists.
        prisma.orgMembershipProcess.count({
            where: { AND: [openProcess.where, { id: { notIn: own.reviews } }] },
        }),
        prisma.orgMembershipProcess.count({
            where: { AND: [applicationsIncompleteWhere(canReviewBackgroundChecks(user)), { id: { notIn: own.reviews } }] },
        }),
        // The rows the Applications page offers "Record refund" on, for denied households.
        prisma.orgMembershipProcess.count({
            where: { AND: [refundableApplication.where, { orgMembership: { status: "DENIED" } }] },
        }),
        prisma.trustedAdultReview.count({
            where: { status: "PENDING_BOARD_REVIEW", trustedAdult: { household: { archivedAt: null } } },
        }),
        countHouseholdsMissingValidContact(),
        // Households nobody has claimed via Google sign-in yet: a lead has an
        // email to chase but no lead has signed in. Shared predicate with /api/membership-audit/unclaimed-households
        // so the badge count and the list can't diverge.
        prisma.household.count({
            where: UNCLAIMED_HOUSEHOLD_WHERE,
        }),
        // People Resend has reported as undeliverable (bounce/complaint), not since
        // cleared by a later delivery. See Person.emailUndeliverableAt / webhooks/resend.
        prisma.person.count({
            where: { emailUndeliverableAt: { not: null }, ...IN_LIVE_HOUSEHOLD },
        }),
        // Programs priced on a tier with no matching Shopify variant — paid enrollment
        // silently can't check out. Same condition as the list/detail UI, shared via
        // programCheckoutBrokenWhere (see lib/programCheckout.ts).
        isProgramStoreClosed().then((closed) => prisma.program.count({ where: programCheckoutBrokenWhere(closed) })),
        openPaymentProblems(user),
        // Required membership settings — count how many are still unset so the board
        // sees a red pill until all are configured. Empty string counts as unset for
        // the Shopify fields; isRecheckPolicySet says whether the re-check interval is set;
        // a null orgMembershipYearBoundary means the renewal cycle has no anchor date.
        prisma.boardSettings.findUnique({
            where: { id: 1 },
            select: { volunteerFamilyDiscountCode: true, bgRecheckMonths: true, orgMembershipYearBoundary: true, standardMembershipFeeCents: true, volunteerMembershipFeeCents: true, ...REQUIRED_EMAIL_SELECT },
        }),
        // Cron sweeps that stopped running, plus ones running but failing rows. The
        // schedule lives in a separate infra repo, so this is the app's only way to
        // notice its own nightly sweep stopped working. See lib/cronRuns.ts.
        countUnhealthyCronJobs(),
        countProblems(),
    ]);
    const settingsMisconfig =
        (await liveYearVariantUnset(boardSettings?.orgMembershipYearBoundary, await orgToday())) +
        (boardSettings?.volunteerFamilyDiscountCode ? 0 : 1) +
        (isRecheckPolicySet(boardSettings?.bgRecheckMonths) ? 0 : 1) +
        (boardSettings?.orgMembershipYearBoundary ? 0 : 1) +
        membershipFeesUnset(boardSettings);
    return {
        admin: { membership, applicationsTotal, applicationsIncomplete, applicationsAwaitingRefund, trustedAdults, householdsMissingContact, unclaimedHouseholds, brokenEmails, settingsMisconfig, programsMisconfig, openPaymentExceptions },
        // Env-var/deploy gaps and unset Settings → Email addresses and From (presence checks), cron sweeps that
        // stopped running or stopped working, and Problems stuck more than a day all fold into the
        // single red System Status pill.
        configHealth: { openIssues: openConfigIssues([...getConfigHealth(), ...emailAddressChecks(boardSettings), await emailFromCheck()]), unhealthyCronJobs, stuckProblems },
    };
}

/** Finance surface: the scholarship / payment-plan requests a finance holder decides, and the records long waiting to post to QuickBooks. */
async function financeCounts(): Promise<NonNullable<TodoCounts["finance"]>> {
    const [paymentPlanPending, membershipPaymentPlanPending, aging] = await Promise.all([
        // Mirrors GET /api/finance-ops/payment-plans' default filter so the badge can't
        // over-count. PENDING_HOLD_FAILED rows (inventoryHeldAt null) sit in the Board's
        // Shopify reconciliation queue instead.
        prisma.programParticipant.count({
            where: STATES.PENDING_HELD.where,
        }),
        prisma.orgMembershipProcess.count({ where: { status: "PENDING_PAYMENT", isPaymentPlanRequested: true, orgMembership: { household: { archivedAt: null } } } }),
        postingAging().catch((err: unknown) => {
            console.error("nav counts: QuickBooks posting aging failed", err);
            return { aged: [], thresholdDays: WAIT_WARNING_DAYS };
        }),
    ]);
    return { paymentPlanPending, membershipPaymentPlanPending, qbPostingAged: aging.aged.length, qbWaitWarningDays: aging.thresholdDays };
}
